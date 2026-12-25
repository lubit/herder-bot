use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt, symlink};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use herdr_bot_core::{DbHandle, EnsureChatParams, ensure_chat_in, ensure_run_summary_turn_in_tx};
use herdr_bot_protocol::{RunAnswerRequest, RunCancelRequest, WorkerKeepRequest};
use uuid::Uuid;

use crate::control_plane::{
    BoardItemKind, BoardItemStatus, BoardUpsertRequest, WorkerControlPlane,
};
use crate::dispatcher::{DispatcherOptions, WorkerDispatcher};
use crate::guard::{
    GuardPhase, GuardResult, Mismatch, TerminalFingerprint, WorkerAgent, inspect_terminal_instance,
};
use crate::hc_client::{
    HcClient, HcCoreSession, HcError, HcFuture, HcTerminal, TerminalForeground,
    TerminalRunRequest, TerminalStatus,
};
use crate::protocol::{
    RejectedEventCode, WorkerAnswer, WorkerAnswerStatus, WorkerEvent, WorkerEventKind,
    assert_attempt_directory, consume_worker_event_file, read_worker_answer, scan_worker_events,
    write_event, write_worker_answer,
};
use crate::run_store::{RunDispatchRequest, RunStore, RunStoreOptions, TargetKind, WorkerTarget};
use crate::supervisor::{RunSupervisor, RunSupervisorOptions};
use crate::{EventOutcome, TerminalDispatchStatus, WorkerError};

fn temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .expect("create temp dir");
    dir
}

fn open_test_store(root: &std::path::Path) -> (DbHandle, RunStore) {
    let db_path = root.join("botd.sqlite");
    let db = DbHandle::open(&db_path).expect("open db");
    db.with_conn(|conn| {
        ensure_chat_in(
            conn,
            &EnsureChatParams {
                chat_id: "default",
                bot_id: Some("main"),
                channel: Some("herdr_local"),
                external_thread_id: None,
                scope_space_id: None,
                scope_repo: None,
            },
            &[],
        )?;
        Ok(())
    })
    .expect("seed default chat");
    let store = RunStore::new(db.clone(), RunStoreOptions::default());
    (db, store)
}

#[derive(Default)]
struct MockHcState {
    terminals: BTreeMap<String, HcTerminal>,
    sent: Vec<(String, String)>,
    killed: Vec<String>,
    removed: Vec<String>,
}

#[derive(Clone, Default)]
struct MockHc {
    state: Arc<Mutex<MockHcState>>,
}

impl MockHc {
    fn insert(&self, term: HcTerminal) {
        let mut guard = self.state.lock().unwrap();
        guard.terminals.insert(term.address.clone(), term);
    }

    fn find(&self, target: &str) -> Option<HcTerminal> {
        let guard = self.state.lock().unwrap();
        guard
            .terminals
            .get(target)
            .cloned()
            .or_else(|| {
                guard
                    .terminals
                    .values()
                    .find(|t| t.name.as_deref() == Some(target))
                    .cloned()
            })
    }
}

impl HcClient for MockHc {
    fn ls(&self) -> HcFuture<'_, Vec<HcTerminal>> {
        let items = self.state.lock().unwrap().terminals.values().cloned().collect();
        Box::pin(async move { Ok(items) })
    }

    fn get(&self, terminal: &str) -> HcFuture<'_, HcTerminal> {
        let found = self.find(terminal);
        Box::pin(async move {
            found.ok_or_else(|| HcError::Command {
                command: "get",
                kind: "not_found".into(),
            })
        })
    }

    fn core_session(&self) -> HcFuture<'_, HcCoreSession> {
        Box::pin(async {
            Ok(HcCoreSession {
                host_id: "local".into(),
                core_session_id: "core-session-1".into(),
            })
        })
    }

    fn run_terminal(&self, _args: &[String]) -> HcFuture<'_, HcTerminal> {
        Box::pin(async {
            Err(HcError::Command {
                command: "run",
                kind: "mock_unconfigured".into(),
            })
        })
    }

    fn connect_terminal_run(&self, _request: &TerminalRunRequest) -> HcFuture<'_, HcTerminal> {
        Box::pin(async {
            Err(HcError::Command {
                command: "connect",
                kind: "mock_unconfigured".into(),
            })
        })
    }

    fn send(&self, terminal: &str, message: &str) -> HcFuture<'_, ()> {
        self.state
            .lock()
            .unwrap()
            .sent
            .push((terminal.to_owned(), message.to_owned()));
        Box::pin(async { Ok(()) })
    }

    fn kill(&self, terminal: &str) -> HcFuture<'_, ()> {
        let mut guard = self.state.lock().unwrap();
        guard.killed.push(terminal.to_owned());
        if let Some(t) = guard
            .terminals
            .values_mut()
            .find(|t| t.address == terminal || t.name.as_deref() == Some(terminal))
        {
            t.state = Some("finished".into());
        }
        Box::pin(async { Ok(()) })
    }

    fn rm(&self, terminal: &str) -> HcFuture<'_, ()> {
        let mut guard = self.state.lock().unwrap();
        guard.removed.push(terminal.to_owned());
        guard
            .terminals
            .retain(|_, t| t.address != terminal && t.name.as_deref() != Some(terminal));
        Box::pin(async { Ok(()) })
    }
}

#[test]
fn protocol_enforces_0700_0600_nofollow_hardlink_and_caps() {
    let root = temp_dir("worker-proto");
    let attempt_dir = root.join("attempt");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&attempt_dir)
        .unwrap();

    let identity = assert_attempt_directory(&attempt_dir, None).expect("valid 0700 dir");
    assert_eq!(
        assert_attempt_directory(&attempt_dir, Some(&identity)).unwrap(),
        identity
    );

    // Reject loose directory mode (0755)
    let loose_dir = root.join("loose");
    fs::DirBuilder::new()
        .mode(0o755)
        .create(&loose_dir)
        .unwrap();
    fs::set_permissions(&loose_dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(assert_attempt_directory(&loose_dir, None).is_err());

    // Write valid event and scan
    let mut ev = WorkerEvent {
        protocol_version: 1,
        event_id: "event-0001".into(),
        seq: 1,
        kind: WorkerEventKind::Question,
        text: "Pick deployment mode".into(),
        choices: Some(vec!["canary".into(), "full".into()]),
        allow_text: Some(true),
        diff_summary: None,
    };
    ev.validate().unwrap();
    let written = write_event(&attempt_dir, Some(&identity), ev, &[]).unwrap();
    assert_eq!(written.event.event_id, "event-0001");

    // Reject symlinked event file
    let external = root.join("outside.json");
    fs::write(&external, b"{}").unwrap();
    symlink(&external, attempt_dir.join("ev.symlink01.json")).unwrap();

    // Reject hardlinked event file (nlink > 1)
    let hl_src = root.join("hl.json");
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&hl_src)
            .unwrap();
        f.write_all(br#"{"protocol_version":1}"#).unwrap();
    }
    fs::hard_link(&hl_src, attempt_dir.join("ev.hardlink1.json")).unwrap();

    // Reject oversized (>64 KiB) event file
    let big = attempt_dir.join("ev.oversized1.json");
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&big)
            .unwrap();
        f.write_all(&vec![b' '; 70_000]).unwrap();
    }

    let scan = scan_worker_events(&attempt_dir, &identity, &[]).unwrap();
    assert_eq!(scan.events.len(), 1);
    assert_eq!(scan.events[0].event.event_id, "event-0001");
    let codes: Vec<_> = scan.rejected.iter().map(|r| r.code).collect();
    assert!(codes.contains(&RejectedEventCode::Symlink));
    assert!(codes.contains(&RejectedEventCode::Hardlink));
    assert!(codes.contains(&RejectedEventCode::TooLarge));

    assert!(
        consume_worker_event_file(
            &attempt_dir,
            &identity,
            &scan.events[0].file_name,
            &scan.events[0].file_identity
        )
        .unwrap()
    );

    // Atomic answer write & readback
    let mut ans = WorkerAnswer::new("event-0001".into(), WorkerAnswerStatus::Answered, 1_700_000_001_000);
    ans.choice = Some("canary".into());
    write_worker_answer(&attempt_dir, &identity, ans, &[]).unwrap();
    let loaded = read_worker_answer(&attempt_dir, Some(&identity), "event-0001", &[])
        .unwrap()
        .expect("answer exists");
    assert_eq!(loaded.choice.as_deref(), Some("canary"));
    assert_eq!(loaded.status, WorkerAnswerStatus::Answered);

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn guard_detects_agent_mismatch_and_stale_instance() {
    let hc = MockHc::default();
    let attempt_id = Uuid::new_v4();
    let tname = crate::guard::terminal_name(attempt_id);
    let mut labels = BTreeMap::new();
    labels.insert(crate::guard::ATTEMPT_LABEL.into(), attempt_id.to_string());
    hc.insert(HcTerminal {
        address: "t99".into(),
        name: Some(tname.clone()),
        labels: Some(labels),
        state: Some("live".into()),
        identity: Some("ghostty".into()),
        instance_id: Some("inst-1".into()),
        created_ms: Some(1_700_000_000_000),
        status: Some(TerminalStatus::Detail {
            state: Some("working".into()),
            app: Some("claude-code".into()),
        }),
        foreground: Some(TerminalForeground {
            name: "claude".into(),
            pid: Some(4242),
            argv: vec!["claude".into()],
        }),
        ..Default::default()
    });

    let fp = TerminalFingerprint {
        host_id: "local".into(),
        core_session_id: "core-session-1".into(),
        terminal_id: "t99".into(),
        terminal_name: tname,
        instance_id: "inst-1".into(),
        native_session_id: None,
        created_ms: 1_700_000_000_000,
        expected_app: WorkerAgent::Codex,
        identity: "ghostty".into(),
        attempt_id: attempt_id.to_string(),
        attempt_identity: Some("1:2:3".into()),
        pid: Some(4242),
    };

    // Expects Codex, sees claude-code -> AppChanged
    let res = inspect_terminal_instance(&hc, &fp, GuardPhase::Live).await;
    assert!(matches!(res, GuardResult::StaleSession(Mismatch::AppChanged)));

    let mut ok_fp = fp.clone();
    ok_fp.expected_app = WorkerAgent::Claude;
    let res2 = inspect_terminal_instance(&hc, &ok_fp, GuardPhase::Live).await;
    assert!(matches!(res2, GuardResult::Ok(_)));
}

#[tokio::test]
async fn run_store_questions_cas_keep_cancel_and_summary_settlement() {
    let root = temp_dir("worker-run-store");
    let (db, store) = open_test_store(&root);
    let hc = Arc::new(MockHc::default());
    let dispatcher =
        WorkerDispatcher::new(store.clone(), hc.clone(), DispatcherOptions::new(root.clone()));
    let cp = WorkerControlPlane::new(dispatcher.clone());

    // Board upsert works
    let up = cp
        .board_upsert(BoardUpsertRequest {
            item_id: None,
            chat_id: Some("default".into()),
            kind: BoardItemKind::Task,
            status: BoardItemStatus::Working,
            title: "Verify Rust worker".into(),
            summary: Some("Testing".into()),
            choices: None,
        })
        .unwrap();
    assert!(up.ok);

    // Create a run with 2 dispatches
    let snapshot = store
        .create_run(
            &RunDispatchRequest {
                objective: "Verify two dispatches".into(),
                dispatches: vec![
                    WorkerTarget {
                        target_kind: TargetKind::Worker,
                        target_agent: WorkerAgent::Codex,
                        repo_path: root.to_string_lossy().into_owned(),
                        title: "Task 1".into(),
                        task_spec: "Inspect crate A".into(),
                    },
                    WorkerTarget {
                        target_kind: TargetKind::Worker,
                        target_agent: WorkerAgent::Agy,
                        repo_path: root.to_string_lossy().into_owned(),
                        title: "Task 2".into(),
                        task_spec: "Inspect crate B".into(),
                    },
                ],
            },
            "default",
            Some("main"),
            None,
            0,
        )
        .unwrap();
    assert_eq!(snapshot.dispatches.len(), 2);

    let d1 = &snapshot.dispatches[0].dispatch_id;
    let d2 = &snapshot.dispatches[1].dispatch_id;
    let a1 = Uuid::new_v4();
    let a2 = Uuid::new_v4();
    store.claim_dispatch(d1, a1).unwrap().unwrap();
    store.claim_dispatch(d2, a2).unwrap().unwrap();

    // Seed fake bot_work rows so bind_worker succeeds
    let now = store.now();
    store
        .immediate(|conn| {
            for (wid, did, att, tid) in [
                ("work-1", d1.as_str(), a1.to_string(), "t101"),
                ("work-2", d2.as_str(), a2.to_string(), "t102"),
            ] {
                conn.execute(
                    "INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, created_at)
                     VALUES (?, 'run', ?, 1, ?, ?, 'local', ?, ?)",
                    rusqlite::params![wid, did, snapshot.run.run_id, att, tid, now],
                )?;
                conn.execute(
                    "INSERT INTO bot_worker_attempts(work_id, chat_id, repo_path, worktree_path, attempt_path, last_activity_at)
                     VALUES (?, 'default', ?, ?, ?, ?)",
                    rusqlite::params![
                        wid,
                        root.to_string_lossy(),
                        root.join(format!("wt-{wid}")).to_string_lossy(),
                        root.join(format!("att-{wid}")).to_string_lossy(),
                        now
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();
    store.bind_worker(d1, &a1.to_string(), "work-1").unwrap();
    store.bind_worker(d2, &a2.to_string(), "work-2").unwrap();

    // Emit question on d1, verify Q<rowid> & CAS conflict
    let ev_q = WorkerEvent {
        protocol_version: 1,
        event_id: "question-0001".into(),
        seq: 1,
        kind: WorkerEventKind::Question,
        text: "Proceed?".into(),
        choices: Some(vec!["yes".into(), "no".into()]),
        allow_text: Some(false),
        diff_summary: None,
    };
    assert_eq!(
        store.apply_worker_event(d1, &a1.to_string(), ev_q).unwrap(),
        EventOutcome::Applied
    );

    let view = store.run_status(&snapshot.run.run_id, Some("main")).unwrap();
    assert_eq!(view.questions.len(), 1);
    let q = &view.questions[0];
    let short_ref = q.short_id.clone();

    // Wrong version -> VersionConflict
    let bad_cas = store.answer_question(
        &RunAnswerRequest {
            question_id: short_ref.clone(),
            choice: Some("yes".into()),
            text: None,
            version: q.version + 99,
        },
        "human",
    );
    assert!(matches!(bad_cas, Err(WorkerError::VersionConflict { .. })));

    // Valid answer via Q<rowid>
    let answered = store
        .answer_question(
            &RunAnswerRequest {
                question_id: short_ref,
                choice: Some("yes".into()),
                text: None,
                version: q.version,
            },
            "human",
        )
        .unwrap();
    assert_eq!(answered.status, "answered");
    assert_eq!(answered.answer_text.as_deref(), Some("yes"));

    // Mark work-2 as human_kept -> immediately settles d2 to taken_over without killing PTY
    let keep = store
        .keep_worker(&WorkerKeepRequest {
            terminal_id: "t102".into(),
            work_id: Some("work-2".into()),
        })
        .unwrap();
    assert!(keep.ok);
    let d2_after = store.get_dispatch(d2).unwrap().unwrap();
    assert_eq!(d2_after.status, "taken_over");
    assert!(hc.state.lock().unwrap().killed.is_empty());
    // Subsequent cancel_dispatch on already-settled taken_over returns Conflict("already_settled")
    let cancel_res = cp
        .cancel(
            &RunCancelRequest::Dispatch {
                dispatch_id: d2.clone(),
            },
            Some("main"),
        )
        .await;
    assert!(matches!(cancel_res, Err(WorkerError::Conflict("already_settled"))));

    // Finish d1 with Done -> run reaches awaiting_summary, summary turn queued
    let ev_done = WorkerEvent {
        protocol_version: 1,
        event_id: "done-event-0001".into(),
        seq: 2,
        kind: WorkerEventKind::Done,
        text: "All verified".into(),
        choices: None,
        allow_text: None,
        diff_summary: None,
    };
    assert_eq!(
        store.apply_worker_event(d1, &a1.to_string(), ev_done).unwrap(),
        EventOutcome::Applied
    );

    let woken = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let woken_ref = woken.clone();
    let sup = RunSupervisor::new(
        dispatcher,
        RunSupervisorOptions::new(Arc::new(move |bot, turn| {
            woken_ref
                .lock()
                .unwrap()
                .push((bot.to_owned(), turn.to_owned()));
        })),
    );
    let turns = sup.wake_pending_summaries().await.unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(woken.lock().unwrap().len(), 1);

    // Ensure summary turn is idempotent across retries
    let same_turn = db
        .with_conn(|conn| ensure_run_summary_turn_in_tx(conn, &snapshot.run.run_id, now + 2))
        .unwrap()
        .unwrap();
    assert_eq!(same_turn.turn_id, turns[0]);

    // Verify settle_dispatch monotonicity on already-settled dispatch
    assert!(
        store
            .settle_dispatch(
                d1,
                Some(&a1.to_string()),
                TerminalDispatchStatus::Failed,
                None
            )
            .unwrap()
            .is_none()
    );

    let _ = fs::remove_dir_all(&root);
}
