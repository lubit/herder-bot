use std::path::Path;
use std::sync::Arc;

use herdr_bot_core::{
    DbHandle, EnsureChatParams, ensure_chat_in, ensure_run_summary_turn_in_tx, is_valid_bot_id,
    now_ms, redact_text, sha256_utf16le_hex,
};
use herdr_bot_protocol::{ChatTurnRecord, DispatchRecord, ListRunsResponse, RunRecord, RunSnapshotView};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use uuid::Uuid;

use crate::dispatch_record::{dispatch_row, get_dispatch, get_run, rows, run_row};
use crate::protocol::truncate_utf16;
use crate::{WorkerAgent, WorkerError, WorkerResult, trim_text, valid_id, valid_line};

pub const DEFAULT_DISPATCH_DEADLINE_MS: u64 = 30 * 60 * 1000;
pub const DEFAULT_QUESTION_TTL_MS: u64 = 30 * 60 * 1000;

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetKind {
    #[default]
    Worker,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerTarget {
    #[serde(default)]
    pub target_kind: TargetKind,
    #[serde(default)]
    pub target_agent: WorkerAgent,
    pub repo_path: String,
    pub title: String,
    pub task_spec: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunDispatchRequest {
    pub objective: String,
    pub dispatches: Vec<WorkerTarget>,
}

#[derive(Clone)]
pub struct RunStoreOptions {
    pub clock: fn() -> u64,
    pub secrets: Vec<String>,
    pub dispatch_deadline_ms: u64,
    pub question_ttl_ms: Option<u64>,
    pub notify: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl Default for RunStoreOptions {
    fn default() -> Self {
        Self {
            clock: now_ms,
            secrets: Vec::new(),
            dispatch_deadline_ms: DEFAULT_DISPATCH_DEADLINE_MS,
            question_ttl_ms: Some(DEFAULT_QUESTION_TTL_MS),
            notify: None,
        }
    }
}

#[derive(Clone)]
pub struct RunStore {
    db: DbHandle,
    options: Arc<RunStoreOptions>,
}

impl RunStore {
    pub fn new(db: DbHandle, options: RunStoreOptions) -> Self {
        Self { db, options: Arc::new(options) }
    }

    pub fn now(&self) -> u64 { (self.options.clock)() }

    pub(crate) fn secrets(&self) -> &[String] { &self.options.secrets }

    pub(crate) fn clean(&self, text: &str) -> String { redact_text(text, self.secrets()) }

    pub(crate) fn notify(&self) {
        if let Some(notify) = &self.options.notify { notify(); }
    }

    pub(crate) fn question_expires_at(&self, now: u64) -> Option<u64> {
        self.options.question_ttl_ms.filter(|ttl| *ttl > 0).map(|ttl| now.saturating_add(ttl))
    }

    pub(crate) fn read<T>(&self, operation: impl FnOnce(&Connection) -> WorkerResult<T>) -> WorkerResult<T> {
        self.db.with_conn(|conn| Ok(operation(conn)))?
    }

    pub(crate) fn immediate<T>(
        &self, operation: impl FnOnce(&Transaction<'_>) -> WorkerResult<T>,
    ) -> WorkerResult<T> {
        self.db.with_conn(|conn| Ok((|| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let result = operation(&tx)?;
            tx.commit()?;
            Ok(result)
        })()))?
    }

    pub fn create_run(
        &self, request: &RunDispatchRequest, chat_id: &str, bot_id: Option<&str>,
        turn_id: Option<&str>, delegation_depth: u8,
    ) -> WorkerResult<RunSnapshotView> {
        let objective = trim_text(&request.objective, 128_000)?;
        if !valid_id(chat_id) || bot_id.is_some_and(|id| !is_valid_bot_id(id))
            || turn_id.is_some_and(|id| !valid_id(id)) || delegation_depth > 1
            || !(1..=32).contains(&request.dispatches.len()) {
            return Err(WorkerError::InvalidInput("Invalid Run origin or dispatch count"));
        }
        for target in &request.dispatches {
            validate_repo(&target.repo_path)?;
            trim_text(&target.title, 256)?;
            trim_text(&target.task_spec, 128_000)?;
        }
        let run_id = format!("run_{}", Uuid::new_v4());
        self.immediate(|tx| {
            assert_can_orchestrate(tx, chat_id)?;
            let chat = ensure_chat_in(tx, &chat_params(chat_id, bot_id), self.secrets())?;
            let turn_id = resolve_origin_turn(tx, chat_id, turn_id, objective, self.secrets())?;
            let now = self.now();
            let ttl = self.options.dispatch_deadline_ms;
            let deadline = (ttl > 0).then(|| now.saturating_add(ttl));
            tx.execute(
                "INSERT INTO bot_runs(run_id, initiator_bot_id, origin_chat_id, origin_turn_id,
                    origin_channel, objective, delegation_depth, status, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)",
                params![run_id, chat.bot_id, chat_id, turn_id, chat.channel, self.clean(objective),
                    delegation_depth, now, now],
            )?;
            for (index, target) in request.dispatches.iter().enumerate() {
                tx.execute(
                    "INSERT INTO bot_run_dispatches(dispatch_id, run_id, seq, target_kind, target_agent,
                        repo_path, title, task_spec, status, current_attempt_id, deadline_at, created_at, updated_at)
                     VALUES (?, ?, ?, 'worker', ?, ?, ?, ?, 'queued', ?, ?, ?, ?)",
                    params![format!("disp_{}", Uuid::new_v4()), run_id, index + 1, target.target_agent.as_str(),
                        target.repo_path, self.clean(target.title.trim()), self.clean(target.task_spec.trim()),
                        Uuid::new_v4().to_string(), deadline, now, now],
                )?;
            }
            Ok(())
        })?;
        self.run_status(&run_id, bot_id)
    }

    pub fn run_status(&self, run_id: &str, bot_id: Option<&str>) -> WorkerResult<RunSnapshotView> {
        if !valid_id(run_id) { return Err(WorkerError::InvalidInput("Invalid run_id")); }
        self.list_runs(Some(run_id), bot_id, None, 1)?.run.ok_or(WorkerError::NotFound("run_not_found"))
    }

    pub fn list_runs(&self, run_id: Option<&str>, bot_id: Option<&str>, status: Option<&str>, limit: usize)
        -> WorkerResult<ListRunsResponse> {
        if run_id.is_some_and(|id| !valid_id(id)) || !(1..=100).contains(&limit) {
            return Err(WorkerError::InvalidInput("Invalid run_id or limit"));
        }
        Ok(herdr_bot_core::list_runs(&self.db, run_id, bot_id, status, limit)?)
    }

    pub fn get_run(&self, id: &str) -> WorkerResult<Option<RunRecord>> {
        self.read(|conn| Ok(get_run(conn, id)?))
    }

    pub fn get_dispatch(&self, id: &str) -> WorkerResult<Option<DispatchRecord>> {
        self.read(|conn| Ok(get_dispatch(conn, id)?))
    }

    pub fn list_queued_dispatches(&self, limit: usize) -> WorkerResult<Vec<DispatchRecord>> {
        self.read(|conn| Ok(rows(conn,
            "SELECT d.* FROM bot_run_dispatches d JOIN bot_runs r USING(run_id)
             WHERE d.status = 'queued' AND r.status = 'running' ORDER BY d.created_at, d.seq, d.rowid LIMIT ?",
            [limit], dispatch_row)?))
    }

    pub fn list_starting_dispatches(&self) -> WorkerResult<Vec<DispatchRecord>> {
        self.read(|conn| Ok(rows(conn,
            "SELECT * FROM bot_run_dispatches WHERE status = 'starting' ORDER BY created_at, seq, rowid",
            [], dispatch_row)?))
    }

    pub fn list_active_dispatches(&self) -> WorkerResult<Vec<DispatchRecord>> {
        self.read(|conn| Ok(rows(conn,
            "SELECT * FROM bot_run_dispatches WHERE status IN ('running','waiting_for_input') ORDER BY created_at, seq, rowid",
            [], dispatch_row)?))
    }

    pub(crate) fn dispatches_with_worker_events(&self) -> WorkerResult<Vec<DispatchRecord>> {
        self.read(|conn| Ok(rows(conn,
            "SELECT d.* FROM bot_run_dispatches d JOIN bot_work w ON w.work_id = d.work_id
             JOIN bot_worker_attempts a USING(work_id) WHERE a.attempt_identity IS NOT NULL
             AND (d.status IN ('running','waiting_for_input') OR
                  (d.status IN ('done','failed','canceled','timed_out','taken_over')
                   AND w.current = 1 AND w.closed_at IS NULL))
             ORDER BY d.created_at, d.seq, d.rowid",
            [], dispatch_row)?))
    }

    pub(crate) fn dispatches_to_stop(&self) -> WorkerResult<Vec<DispatchRecord>> {
        self.read(|conn| Ok(rows(conn,
            "SELECT d.* FROM bot_run_dispatches d JOIN bot_work w ON w.work_id = d.work_id
             JOIN bot_worker_attempts a USING(work_id)
             WHERE d.status IN ('canceled','timed_out','failed') AND w.current = 1
             AND w.closed_at IS NULL AND w.human_kept = 0 AND a.reap_phase IS NULL
             ORDER BY d.created_at, d.seq, d.rowid",
            [], dispatch_row)?))
    }

    pub fn claim_dispatch(&self, id: &str, attempt: Uuid) -> WorkerResult<Option<DispatchRecord>> {
        self.immediate(|tx| Ok(tx.query_row(
            "UPDATE bot_run_dispatches SET status = 'starting', current_attempt_id = ?, updated_at = ?
             WHERE dispatch_id = ? AND status = 'queued' AND EXISTS (
                SELECT 1 FROM bot_runs r WHERE r.run_id = bot_run_dispatches.run_id AND r.status = 'running')
             RETURNING *", params![attempt.to_string(), self.now(), id], dispatch_row,
        ).optional()?))
    }

    pub fn bind_worker(&self, dispatch: &str, attempt: &str, work: &str) -> WorkerResult<Option<DispatchRecord>> {
        self.immediate(|tx| bind_worker_in_tx(tx, dispatch, attempt, work, self.now()))
    }

    pub fn ensure_summary_turn(&self, run_id: &str) -> WorkerResult<Option<ChatTurnRecord>> {
        self.immediate(|tx| Ok(ensure_run_summary_turn_in_tx(tx, run_id, self.now())?))
    }

    pub(crate) fn pending_summary_runs(&self) -> WorkerResult<Vec<RunRecord>> {
        self.read(|conn| Ok(rows(conn,
            "SELECT r.* FROM bot_runs r LEFT JOIN chat_turns t ON t.turn_id = r.summary_turn_id
             WHERE r.status IN ('running','synthesizing')
             AND NOT EXISTS (SELECT 1 FROM bot_run_dispatches d WHERE d.run_id = r.run_id
                             AND d.status NOT IN ('done','failed','canceled','timed_out','taken_over'))
             AND (t.turn_id IS NULL OR t.status NOT IN ('running','needs_you')) ORDER BY r.updated_at, r.rowid",
            [], run_row)?))
    }
}

pub(crate) fn bind_worker_in_tx(
    tx: &Transaction<'_>, dispatch: &str, attempt: &str, work: &str, now: u64,
) -> WorkerResult<Option<DispatchRecord>> {
    let kept: Option<bool> = tx.query_row(
        "SELECT human_kept FROM bot_work WHERE work_id = ? AND attempt_id = ? AND current = 1 AND closed_at IS NULL",
        params![work, attempt], |row| row.get(0),
    ).optional()?;
    let Some(kept) = kept else { return Ok(None); };
    let status = if kept { "taken_over" } else { "running" };
    let settled_at = kept.then_some(now);
    let bound = tx.query_row(
        "UPDATE bot_run_dispatches SET work_id = ?, status = ?, settled_at = ?, updated_at = ?
         WHERE dispatch_id = ? AND current_attempt_id = ? AND status IN ('starting','running')
           AND (work_id IS NULL OR work_id = ?) AND EXISTS (
               SELECT 1 FROM bot_runs r WHERE r.run_id = bot_run_dispatches.run_id AND r.status = 'running')
         RETURNING *", params![work, status, settled_at, now, dispatch, attempt, work], dispatch_row,
    ).optional()?;
    if let Some(dispatch) = &bound && kept {
        ensure_run_summary_turn_in_tx(tx, &dispatch.run_id, now)?;
    }
    Ok(bound)
}

pub(crate) fn validate_repo(repo: &str) -> WorkerResult<()> {
    if !valid_line(repo, 4096) || !Path::new(repo).is_absolute() || !Path::new(repo).is_dir() {
        return Err(WorkerError::InvalidInput("repo_path must identify an existing absolute directory"));
    }
    Ok(())
}

pub(crate) fn chat_params<'a>(chat_id: &'a str, bot_id: Option<&'a str>) -> EnsureChatParams<'a> {
    EnsureChatParams { chat_id, bot_id, channel: Some("herdr_local"),
        external_thread_id: None, scope_space_id: None, scope_repo: None }
}

pub(crate) fn assert_can_orchestrate(conn: &Connection, chat: &str) -> WorkerResult<()> {
    let busy: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_turns WHERE chat_id = ?
          AND turn_kind = 'run_summary' AND status IN ('running','needs_you'))", [chat], |row| row.get(0),
    )?;
    if busy { return Err(WorkerError::Conflict("Orchestration is disabled during a Run summary")); }
    Ok(())
}

fn resolve_origin_turn(
    tx: &Transaction<'_>, chat: &str, turn: Option<&str>, objective: &str, secrets: &[String],
) -> WorkerResult<String> {
    let origin: Option<(String, String)> = tx.query_row(
        "SELECT turn_id, turn_kind FROM chat_turns WHERE chat_id = ?1 AND
          ((?2 IS NOT NULL AND turn_id = ?2) OR (?2 IS NULL AND (status = 'running' OR turn_kind = 'user')))
         ORDER BY (status = 'running') DESC, rowid DESC LIMIT 1",
        params![chat, turn], |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    if let Some((id, kind)) = origin {
        if kind == "run_summary" {
            return Err(WorkerError::Conflict("Orchestration is disabled during a Run summary"));
        }
        return Ok(id);
    }
    if turn.is_some() { return Err(WorkerError::NotFound("origin_turn_not_found")); }

    let turn_id = format!("turn_{}", Uuid::new_v4());
    let text = truncate_utf16(objective, 2_000);
    tx.execute(
        "INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, turn_kind, status)
         VALUES (?, ?, ?, ?, 'user', 'queued')",
        params![turn_id, chat, format!("run_origin:{}", Uuid::new_v4()), redact_text(text, secrets)],
    )?;
    tx.execute("INSERT INTO chat_turn_fingerprints(turn_id, fingerprint) VALUES (?, ?)",
        params![turn_id, sha256_utf16le_hex(text)])?;
    Ok(turn_id)
}
