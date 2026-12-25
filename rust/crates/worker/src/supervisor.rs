use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use herdr_bot_protocol::{DispatchRecord, QuestionView};
use serde_json::json;
use tokio::sync::Mutex;
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::dispatch_record::TerminalDispatchStatus;
use crate::dispatcher::{WorkerAction, WorkerDispatcher, WorkerInspection};
use crate::guard::WorkerAgent;
use crate::launch::WorkerTask;
use crate::protocol::{
    RejectedEventCode, WorkerAnswer, WorkerAnswerStatus, WorkerEventKind,
    consume_worker_event_file, scan_worker_events, write_worker_answer,
};
use crate::reply::{consume_independent_reply, consume_legacy, legacy_run_event};
use crate::run_store::RunStore;
use crate::run_transitions::EventOutcome;
use crate::{WorkerError, WorkerResult};

pub const DEFAULT_SUPERVISOR_INTERVAL: Duration = Duration::from_secs(3);
pub const DEFAULT_MAX_CONCURRENT_LAUNCHES: usize = 3;
pub const DEFAULT_IDLE_NO_REPLY_MS: u64 = 120_000;
pub const DEFAULT_NUDGE_GRACE_MS: u64 = 120_000;

const NO_REPLY_NUDGE_PROMPT: &str = concat!(
    "[Herdr supervisor] Your terminal is idle without a staged event. ",
    "Please report completion with `hc-bot reply --kind done --text-file -` ",
    "or ask for input with `hc-bot reply --kind question --text-file -`.",
);

pub type SummaryWakeFn = Arc<dyn Fn(&str, &str) + Send + Sync>;

#[derive(Clone)]
pub struct RunSupervisorOptions {
    pub max_concurrent_launches: usize,
    pub idle_no_reply_ms: u64,
    pub nudge_grace_ms: u64,
    pub idle_reap_ttl_ms: u64,
    pub tick_interval: Duration,
    pub wake_summary: SummaryWakeFn,
}

impl RunSupervisorOptions {
    pub fn new(wake_summary: SummaryWakeFn) -> Self {
        Self {
            max_concurrent_launches: DEFAULT_MAX_CONCURRENT_LAUNCHES,
            idle_no_reply_ms: DEFAULT_IDLE_NO_REPLY_MS,
            nudge_grace_ms: DEFAULT_NUDGE_GRACE_MS,
            idle_reap_ttl_ms: 0,
            tick_interval: DEFAULT_SUPERVISOR_INTERVAL,
            wake_summary,
        }
    }
}

#[derive(Default)]
struct SupervisorState {
    nudged_at: HashMap<String, u64>,
    woken_summaries: HashMap<String, usize>,
}

#[derive(Clone)]
pub struct RunSupervisor {
    dispatcher: WorkerDispatcher,
    options: RunSupervisorOptions,
    stopping: Arc<AtomicBool>,
    state: Arc<Mutex<SupervisorState>>,
}

impl RunSupervisor {
    pub fn new(dispatcher: WorkerDispatcher, options: RunSupervisorOptions) -> Self {
        Self {
            dispatcher,
            options,
            stopping: Arc::new(AtomicBool::new(false)),
            state: Arc::new(Mutex::new(SupervisorState::default())),
        }
    }

    pub fn store(&self) -> &RunStore {
        self.dispatcher.store()
    }

    pub fn dispatcher(&self) -> &WorkerDispatcher {
        &self.dispatcher
    }

    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    pub async fn recover(&self) -> WorkerResult<()> {
        self.stopping.store(false, Ordering::SeqCst);
        self.recover_starting_dispatches().await?;
        let _ = self.stop_settled_dispatches().await;
        let _ = self.deliver_pending_answers().await;
        let _ = self.wake_pending_summaries().await;
        Ok(())
    }

    pub async fn tick(&self) -> WorkerResult<()> {
        if self.is_stopping() {
            return Ok(());
        }
        self.launch_queued_dispatches().await?;
        if self.is_stopping() {
            return Ok(());
        }
        self.scan_active_dispatch_events().await?;
        if self.is_stopping() {
            return Ok(());
        }
        self.scan_independent_replies()?;
        if self.is_stopping() {
            return Ok(());
        }
        let _ = self.deliver_pending_answers().await?;
        if self.is_stopping() {
            return Ok(());
        }
        self.handle_expirations_and_stalls().await?;
        if self.is_stopping() {
            return Ok(());
        }
        let _ = self.stop_settled_dispatches().await;
        if self.is_stopping() {
            return Ok(());
        }
        let now = self.store().now();
        let _ = self
            .dispatcher
            .reap_idle_workers(now, self.options.idle_reap_ttl_ms)
            .await;
        let _ = self.wake_pending_summaries().await?;
        Ok(())
    }

    pub async fn run_until(&self, mut shutdown: tokio::sync::watch::Receiver<bool>) {
        if let Err(err) = self.recover().await {
            eprintln!("[herdr-bot] RunSupervisor recover failed: {err}");
        }
        let mut interval = tokio::time::interval(self.options.tick_interval);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        self.stop();
                        break;
                    }
                }
                _ = interval.tick() => {
                    if *shutdown.borrow() || self.is_stopping() {
                        break;
                    }
                    if let Err(err) = self.tick().await {
                        eprintln!("[herdr-bot] RunSupervisor tick failed: {err}");
                    }
                }
            }
        }
    }

    async fn recover_starting_dispatches(&self) -> WorkerResult<()> {
        for dispatch in self.store().list_starting_dispatches()? {
            let Some(attempt_str) = dispatch.current_attempt_id.as_deref() else {
                self.store().settle_dispatch(
                    &dispatch.dispatch_id,
                    None,
                    TerminalDispatchStatus::Failed,
                    Some(&json!({
                        "close_status": "dispatch_failed",
                        "reason": "missing_attempt_id_on_recovery",
                    })),
                )?;
                continue;
            };
            let Ok(attempt_uuid) = Uuid::parse_str(attempt_str) else {
                self.store().settle_dispatch(
                    &dispatch.dispatch_id,
                    Some(attempt_str),
                    TerminalDispatchStatus::Failed,
                    Some(&json!({
                        "close_status": "dispatch_failed",
                        "reason": "invalid_attempt_id_on_recovery",
                    })),
                )?;
                continue;
            };
            let agent = parse_agent(dispatch.target_agent.as_deref());
            match self
                .dispatcher
                .resume_starting(&dispatch, attempt_uuid, agent)
                .await
            {
                Ok(true) => {}
                Ok(false) => {
                    self.store().settle_dispatch(
                        &dispatch.dispatch_id,
                        Some(attempt_str),
                        TerminalDispatchStatus::Failed,
                        Some(&json!({
                            "close_status": "dispatch_failed",
                            "reason": "terminal_missing_on_recovery",
                        })),
                    )?;
                }
                Err(err) => {
                    eprintln!(
                        "[herdr-bot] RunSupervisor recover dispatch {} failed: {}",
                        dispatch.dispatch_id,
                        self.store().clean(&err.to_string())
                    );
                }
            }
        }
        Ok(())
    }

    async fn launch_queued_dispatches(&self) -> WorkerResult<()> {
        let limit = self.options.max_concurrent_launches.max(1);
        let queued = self.store().list_queued_dispatches(limit)?;
        if queued.is_empty() {
            return Ok(());
        }

        let mut join_set = JoinSet::new();
        for dispatch in queued {
            if self.is_stopping() {
                break;
            }
            let attempt = dispatch
                .current_attempt_id
                .as_deref()
                .and_then(|raw| Uuid::parse_str(raw).ok())
                .unwrap_or_else(Uuid::new_v4);
            let Some(claimed) = self.store().claim_dispatch(&dispatch.dispatch_id, attempt)? else {
                continue;
            };
            let Some(run) = self.store().get_run(&claimed.run_id)? else {
                continue;
            };
            let dispatcher = self.dispatcher.clone();
            join_set.spawn(async move {
                launch_single_dispatch(&dispatcher, claimed, run.origin_chat_id, run.initiator_bot_id, attempt).await;
            });
        }
        while join_set.join_next().await.is_some() {}
        Ok(())
    }

    async fn scan_active_dispatch_events(&self) -> WorkerResult<()> {
        for dispatch in self.store().dispatches_with_worker_events()? {
            let (Some(work_id), Some(attempt_id)) = (
                dispatch.work_id.as_deref(),
                dispatch.current_attempt_id.as_deref(),
            ) else {
                continue;
            };
            let Some(work) = self.store().worker(work_id)? else {
                continue;
            };
            let Some(identity) = work.attempt_identity.as_deref() else {
                continue;
            };

            let secrets = self.store().secrets();
            let scanned = match scan_worker_events(&work.attempt_path, identity, secrets) {
                Ok(scanned) => scanned,
                Err(err) => {
                    eprintln!(
                        "[herdr-bot] RunSupervisor scan events for {} failed: {}",
                        dispatch.dispatch_id,
                        self.store().clean(&err.to_string())
                    );
                    continue;
                }
            };

            for item in scanned.events {
                let kind = item.event.kind;
                let event_id = item.event.event_id.clone();
                let outcome = self.store().apply_worker_event(
                    &dispatch.dispatch_id,
                    attempt_id,
                    item.event,
                )?;
                if outcome == EventOutcome::Duplicate
                    && matches!(kind, WorkerEventKind::Question | WorkerEventKind::Escalation)
                {
                    self.write_rejected_answer_safe(
                        &work.attempt_path,
                        identity,
                        &event_id,
                        "Another question is already open for this dispatch",
                    );
                }
                let _ = consume_worker_event_file(
                    &work.attempt_path,
                    identity,
                    &item.file_name,
                    &item.file_identity,
                );
                if kind == WorkerEventKind::Done && outcome == EventOutcome::Applied {
                    self.state.lock().await.nudged_at.remove(&dispatch.dispatch_id);
                }
            }

            for rejected in scanned.rejected {
                if let Some(event_id) = rejected.event_id.as_deref()
                    && matches!(
                        rejected.code,
                        RejectedEventCode::LimitExceeded
                            | RejectedEventCode::InvalidSchema
                            | RejectedEventCode::TooLarge
                            | RejectedEventCode::InvalidJson
                    )
                {
                    self.write_rejected_answer_safe(
                        &work.attempt_path,
                        identity,
                        event_id,
                        &rejected.reason,
                    );
                }
            }

            if work.reply_identity.is_none()
                && let Ok(Some((file_id, legacy_event))) =
                    legacy_run_event(&work.attempt_path, identity, secrets)
            {
                let is_done = legacy_event.kind == WorkerEventKind::Done;
                let outcome = self.store().apply_worker_event(
                    &dispatch.dispatch_id,
                    attempt_id,
                    legacy_event,
                )?;
                let _ = self.store().immediate(|tx| {
                    tx.execute(
                        "UPDATE bot_worker_attempts SET reply_identity = ? WHERE work_id = ?",
                        rusqlite::params![file_id, work_id],
                    )?;
                    Ok(())
                });
                let _ = consume_legacy(&work.attempt_path, identity, &file_id);
                if is_done && outcome == EventOutcome::Applied {
                    self.state.lock().await.nudged_at.remove(&dispatch.dispatch_id);
                }
            }
        }
        Ok(())
    }

    fn scan_independent_replies(&self) -> WorkerResult<()> {
        for work in self.store().open_independent_workers()? {
            if let Err(err) = consume_independent_reply(self.store(), &work) {
                eprintln!(
                    "[herdr-bot] RunSupervisor independent reply {} failed: {}",
                    work.work_id,
                    self.store().clean(&err.to_string())
                );
            }
        }
        Ok(())
    }

    pub async fn deliver_pending_answers(&self) -> WorkerResult<usize> {
        let mut delivered = 0;
        for question in self.store().list_undelivered_answers()? {
            match self.dispatcher.deliver_answer(&question).await {
                Ok(true) => {
                    self.state.lock().await.nudged_at.remove(&question.dispatch_id);
                    delivered += 1;
                }
                Ok(false) => {}
                Err(err) => {
                    eprintln!(
                        "[herdr-bot] RunSupervisor deliver answer {} failed: {}",
                        question.question_id,
                        self.store().clean(&err.to_string())
                    );
                }
            }
        }
        Ok(delivered)
    }

    async fn handle_expirations_and_stalls(&self) -> WorkerResult<()> {
        let now = self.store().now();
        let expired: Vec<QuestionView> = self.store().expire_questions(now)?;
        for question in expired {
            let _ = self.dispatcher.dismiss_expired_answer(&question);
            if let Some(dispatch) = self.store().get_dispatch(&question.dispatch_id)?
                && let Some(work_id) = dispatch.work_id.as_deref()
            {
                let _ = self.dispatcher.stop(work_id).await;
            }
            self.state.lock().await.nudged_at.remove(&question.dispatch_id);
        }

        for dispatch in self.store().list_active_dispatches()? {
            if dispatch.status != "running" {
                continue;
            }
            let Some(work_id) = dispatch.work_id.as_deref() else {
                continue;
            };
            if dispatch.deadline_at.is_some_and(|deadline| deadline <= now) {
                self.settle_by_timeout_or_stall(
                    &dispatch,
                    TerminalDispatchStatus::TimedOut,
                    json!({ "reason": "deadline_exceeded" }),
                )
                .await?;
                continue;
            }

            let Some(work) = self.store().worker(work_id)? else {
                continue;
            };
            match self.dispatcher.inspect_worker(work_id).await? {
                WorkerInspection::Blocked(WorkerAction::StaleSession { .. }) => {
                    self.state.lock().await.nudged_at.remove(&dispatch.dispatch_id);
                }
                WorkerInspection::Blocked(_) => {}
                WorkerInspection::Ready { terminal, .. } => {
                    if !matches!(terminal.status_state(), Some("idle" | "done")) {
                        self.state.lock().await.nudged_at.remove(&dispatch.dispatch_id);
                        continue;
                    }
                    let prior_nudge = self
                        .state
                        .lock()
                        .await
                        .nudged_at
                        .get(&dispatch.dispatch_id)
                        .copied();
                    if let Some(nudged_at) = prior_nudge {
                        if now.saturating_sub(nudged_at) >= self.options.nudge_grace_ms {
                            self.settle_by_timeout_or_stall(
                                &dispatch,
                                TerminalDispatchStatus::Failed,
                                json!({
                                    "close_status": "no_reply",
                                    "reason": "Worker remained idle without staging an event after nudge",
                                }),
                            )
                            .await?;
                        }
                        continue;
                    }
                    let last_active = work
                        .last_activity_at
                        .max(terminal.status_ms.or(terminal.created_ms).unwrap_or(0));
                    if now.saturating_sub(last_active) >= self.options.idle_no_reply_ms
                        && self.dispatcher.send_if_idle(work_id, NO_REPLY_NUDGE_PROMPT).await?
                            == WorkerAction::Ok
                    {
                        self.state
                            .lock()
                            .await
                            .nudged_at
                            .insert(dispatch.dispatch_id.clone(), now);
                    }
                }
            }
        }
        Ok(())
    }

    async fn settle_by_timeout_or_stall(
        &self,
        dispatch: &DispatchRecord,
        status: TerminalDispatchStatus,
        details: serde_json::Value,
    ) -> WorkerResult<()> {
        self.state.lock().await.nudged_at.remove(&dispatch.dispatch_id);
        let settled = self.store().settle_dispatch(
            &dispatch.dispatch_id,
            dispatch.current_attempt_id.as_deref(),
            status,
            Some(&details),
        )?;
        if settled.is_some() && let Some(work_id) = dispatch.work_id.as_deref() {
            let _ = self.dispatcher.stop(work_id).await;
        }
        Ok(())
    }

    async fn stop_settled_dispatches(&self) -> WorkerResult<()> {
        for dispatch in self.store().dispatches_to_stop()? {
            if let Err(err) = self.dispatcher.stop_settled(&dispatch).await {
                eprintln!(
                    "[herdr-bot] RunSupervisor stop_settled {} failed: {}",
                    dispatch.dispatch_id,
                    self.store().clean(&err.to_string())
                );
            }
        }
        Ok(())
    }

    pub async fn wake_pending_summaries(&self) -> WorkerResult<Vec<String>> {
        let mut woken = Vec::new();
        for run in self.store().pending_summary_runs()? {
            let Some(turn) = self.store().ensure_summary_turn(&run.run_id)? else {
                continue;
            };
            if turn.status != "queued" {
                continue;
            }
            let latest_attempts = self
                .store()
                .get_run(&run.run_id)?
                .map(|r| r.summary_attempts)
                .unwrap_or(run.summary_attempts);
            {
                let mut state = self.state.lock().await;
                if state.woken_summaries.get(&turn.turn_id) == Some(&latest_attempts) {
                    continue;
                }
                state
                    .woken_summaries
                    .insert(turn.turn_id.clone(), latest_attempts);
            }
            (self.options.wake_summary)(&run.initiator_bot_id, &turn.turn_id);
            woken.push(turn.turn_id);
        }
        Ok(woken)
    }

    fn write_rejected_answer_safe(
        &self,
        attempt_path: &std::path::Path,
        identity: &str,
        event_id: &str,
        reason: &str,
    ) {
        let mut answer = WorkerAnswer::new(
            event_id.to_owned(),
            WorkerAnswerStatus::Rejected,
            self.store().now(),
        );
        let truncated: String = reason.chars().take(500).collect();
        answer.reason = Some(truncated);
        if let Err(err) = write_worker_answer(attempt_path, identity, answer, self.store().secrets())
        {
            eprintln!(
                "[herdr-bot] RunSupervisor write rejected answer failed: {}",
                self.store().clean(&err.to_string())
            );
        }
    }
}

async fn launch_single_dispatch(
    dispatcher: &WorkerDispatcher,
    dispatch: DispatchRecord,
    origin_chat_id: String,
    initiator_bot_id: String,
    attempt: Uuid,
) {
    let attempt_str = attempt.to_string();
    let Some(repo_path) = dispatch
        .repo_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        let _ = dispatcher.store().settle_dispatch(
            &dispatch.dispatch_id,
            Some(&attempt_str),
            TerminalDispatchStatus::Failed,
            Some(&json!({
                "close_status": "dispatch_failed",
                "reason": "missing_repo_path",
            })),
        );
        return;
    };
    let agent = parse_agent(dispatch.target_agent.as_deref());
    let task = WorkerTask {
        chat_id: origin_chat_id,
        bot_id: initiator_bot_id,
        external_id: dispatch.dispatch_id.clone(),
        run_tag: Some(dispatch.run_id.clone()),
        attempt_id: attempt,
        repo_path: repo_path.to_owned(),
        agent,
        title: dispatch.title.clone(),
        task_spec: dispatch.task_spec.clone(),
        space_id: None,
    };
    if let Err(err) = dispatcher.dispatch(task).await {
        let message = dispatcher.store().clean(&err.to_string());
        let clipped: String = message.chars().take(500).collect();
        if !matches!(err, WorkerError::Conflict(_)) {
            let _ = dispatcher.store().settle_dispatch(
                &dispatch.dispatch_id,
                Some(&attempt_str),
                TerminalDispatchStatus::Failed,
                Some(&json!({
                    "close_status": "dispatch_failed",
                    "error": clipped,
                })),
            );
        }
    }
}

fn parse_agent(raw: Option<&str>) -> WorkerAgent {
    raw.and_then(|value| value.parse::<WorkerAgent>().ok())
        .unwrap_or(WorkerAgent::Codex)
}
