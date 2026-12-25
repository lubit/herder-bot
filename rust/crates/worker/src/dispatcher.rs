use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::Duration;

use herdr_bot_protocol::DispatchRecord;
use serde::Serialize;
use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio::time::{Instant, sleep, timeout_at};
use uuid::Uuid;

use crate::dispatch_record::WorkerAttempt;
use crate::guard::{
    ATTEMPT_LABEL, GuardPhase, GuardResult, Mismatch, TerminalFingerprint, WorkerAgent,
    bind_terminal_instance, inspect_terminal_instance, terminal_name,
};
use crate::hc_client::{HcClient, HcCoreSession, HcFuture, HcTerminal};
use crate::launch::{LaunchPlan, WORK_LABEL, WorkerTask};
use crate::protocol::assert_attempt_directory;
use crate::run_store::RunStore;
use crate::worker_storage::launch_allowed;
use crate::worktree::remove_worktree;
use crate::{WorkerError, WorkerResult, valid_id};

pub use crate::launch::DispatcherOptions;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum WorkerAction {
    Ok,
    Unavailable,
    HumanKept,
    Closed,
    StaleSession { reason: Mismatch },
}

#[derive(Debug)]
pub struct DispatchedWorker {
    pub work_id: String,
    pub chat_id: String,
    pub run_id: String,
    pub generation: u64,
    pub attempt_id: Uuid,
    pub terminal_id: String,
    pub terminal_name: String,
    pub attempt_identity: String,
    pub attempt_dir: PathBuf,
    pub worktree_path: PathBuf,
    pub fingerprint: TerminalFingerprint,
}

#[derive(Debug)]
#[allow(clippy::large_enum_variant)]
pub enum WorkerInspection {
    Ready { terminal: HcTerminal, fingerprint: TerminalFingerprint },
    Blocked(WorkerAction),
}

#[derive(Clone)]
pub struct WorkerDispatcher {
    pub(crate) store: RunStore,
    pub(crate) hc: Arc<dyn HcClient>,
    pub(crate) options: DispatcherOptions,
    operations: Arc<StdMutex<HashMap<String, Weak<Mutex<()>>>>>,
}

impl WorkerDispatcher {
    pub fn new(store: RunStore, hc: Arc<dyn HcClient>, options: DispatcherOptions) -> Self {
        Self { store, hc, options, operations: Arc::default() }
    }

    pub fn store(&self) -> &RunStore { &self.store }

    fn work_lock(&self, id: &str) -> WorkerResult<Arc<Mutex<()>>> {
        if !valid_id(id) { return Err(WorkerError::InvalidInput("Invalid work_id")); }
        let mut locks = self.operations.lock().map_err(|_| WorkerError::Unavailable("Worker operation lock unavailable"))?;
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(id).and_then(Weak::upgrade) { return Ok(lock); }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(id.to_owned(), Arc::downgrade(&lock));
        Ok(lock)
    }

    pub(crate) async fn lock_work(&self, id: &str) -> WorkerResult<OwnedMutexGuard<()>> {
        Ok(self.work_lock(id)?.lock_owned().await)
    }

    pub(crate) fn try_lock_work(&self, id: &str) -> WorkerResult<Option<OwnedMutexGuard<()>>> {
        Ok(self.work_lock(id)?.try_lock_owned().ok())
    }

    pub(crate) async fn dispatch(&self, task: WorkerTask) -> WorkerResult<DispatchedWorker> {
        let plan = LaunchPlan::new(&self.options, &task).await?;
        let core = self.hc.core_session().await?;
        let _guard = self.lock_work(&plan.work_id).await?;
        let generation = self.store.reserve_worker(&task, &plan, &core.host_id)?;
        let mut attempt_prepared = false;
        let mut tree_prepared = false;
        let mut launch_requested = false;
        let result = async {
            let identity = plan.prepare_directory()?;
            attempt_prepared = true;
            self.store.seal_attempt(&plan.work_id, &identity)?;
            plan.tree.create(&plan.worktree_path, &plan.branch).await?;
            tree_prepared = true;
            if self.hc.core_session().await? != core {
                return Err(WorkerError::Conflict("Core changed while preparing the Worker"));
            }
            let request = plan.terminal_request(&task)?;
            let pending = self.store.immediate(|tx| {
                if !launch_allowed(tx, &plan.work_id)? { return Err(WorkerError::Conflict("Worker dispatch was canceled")); }
                launch_requested = true;
                Ok(if request.env.is_empty() { self.hc.run_terminal(&request.cli_args()) }
                    else { self.hc.connect_terminal_run(&request) })
            })?;
            let deadline = Instant::now() + self.options.startup_timeout;
            let terminal = startup_step(deadline, pending).await??;
            let mut binding = bind_terminal_instance(&core, &terminal, task.attempt_id, task.agent)?;
            binding.attempt_identity = Some(identity.clone());
            if !self.store.persist_binding(&plan.work_id, &binding, self.store.now())? {
                return Err(WorkerError::Conflict("Worker dispatch was canceled"));
            }
            self.await_start(&plan.work_id, &mut binding, &task.task_spec, deadline).await?;
            if !self.store.finish_launch(task.run_tag.as_ref().map(|_| task.external_id.as_str()), &plan.work_id)? {
                return Err(WorkerError::Conflict("Worker dispatch was canceled"));
            }
            Ok(DispatchedWorker { work_id: plan.work_id.clone(), chat_id: task.chat_id.clone(), run_id: plan.run_id.to_string(),
                generation, attempt_id: task.attempt_id, terminal_id: binding.terminal_id.clone(),
                terminal_name: binding.terminal_name.clone(), attempt_identity: identity, attempt_dir: plan.attempt_path.clone(),
                worktree_path: plan.worktree_path.clone(), fingerprint: binding })
        }.await;
        if result.is_err() {
            if launch_requested {
                // The terminal may have been created even when the CLI response was lost.
                let _ = self.stop_reserved(&plan.work_id, &core, task.agent, "dispatch_failed").await;
            } else {
                let retained = tree_prepared && remove_worktree(&plan.tree.repo, &plan.worktree_path).await.is_err();
                if attempt_prepared { let _ = std::fs::remove_dir(&plan.attempt_path); }
                self.store.close_worker(&plan.work_id, if retained { "worktree_retained" } else { "dispatch_failed" }, None)?;
            }
        }
        result
    }

    async fn await_start(&self, id: &str, binding: &mut TerminalFingerprint, text: &str, deadline: Instant) -> WorkerResult<()> {
        let text = self.store.clean(text);
        loop {
            if !self.store.read(|conn| launch_allowed(conn, id))? {
                return Err(WorkerError::Conflict("Worker dispatch was canceled"));
            }
            match startup_step(deadline, inspect_terminal_instance(&*self.hc, binding, GuardPhase::Starting)).await? {
                GuardResult::Ok(terminal) => {
                    binding.pid = terminal.foreground.and_then(|fg| fg.pid);
                    self.store.refresh_binding(binding, id)?;
                    let sent = startup_step(deadline, self.issue(id, |conn, _| launch_allowed(conn, id),
                        || self.hc.send(&binding.terminal_id, &text))).await??;
                    if sent == WorkerAction::Ok { return Ok(()); }
                    if sent != WorkerAction::Unavailable { return Err(WorkerError::Conflict("Worker initial delivery was canceled")); }
                }
                GuardResult::StaleSession(reason) => {
                    self.store.close_worker(id, "stale_session", Some(reason))?;
                    return Err(WorkerError::Conflict("Worker terminal changed during startup"));
                }
                GuardResult::Unavailable => {}
            }
            startup_step(deadline, sleep(Duration::from_millis(100))).await?;
        }
    }

    /// Attaches a persisted starting dispatch to its uniquely labelled terminal after a restart.
    pub async fn rebind(&self, attempt: Uuid, agent: WorkerAgent) -> WorkerResult<Option<String>> {
        let Some(work) = self.store.worker_by_attempt(&attempt.to_string())? else { return Ok(None); };
        let _guard = self.lock_work(&work.work_id).await?;
        let Some(work) = self.store.worker(&work.work_id)? else { return Ok(None); };
        if blocked(&work).is_some() { return Ok(None); }
        let core = self.hc.core_session().await?;
        let Some((terminal, mut binding)) = self.find_reserved(&work, &core, agent).await? else { return Ok(None); };
        let identity = assert_attempt_directory(&work.attempt_path, work.attempt_identity.as_deref())?;
        binding.attempt_identity = Some(identity);
        if let Some(reason) = crate::guard::agent_mismatch(agent, &terminal, GuardPhase::Starting) {
            if reason == Mismatch::Starting { return Ok(None); }
            self.store.close_worker(&work.work_id, "stale_session", Some(reason))?;
            return Ok(None);
        }
        binding.pid = terminal.foreground.and_then(|fg| fg.pid);
        if !self.store.persist_binding(&work.work_id, &binding, self.store.now())? { return Ok(None); }
        Ok(Some(work.work_id))
    }

    pub(crate) async fn resume_starting(&self, dispatch: &DispatchRecord, attempt: Uuid, agent: WorkerAgent) -> WorkerResult<bool> {
        let Some(id) = self.rebind(attempt, agent).await? else { return Ok(false); };
        let _guard = self.lock_work(&id).await?;
        let Some(work) = self.store.worker(&id)? else { return Ok(false); };
        let Some(mut binding) = work.fingerprint else { return Ok(false); };
        if !self.store.read(|conn| launch_allowed(conn, &id))? { return Ok(false); }
        // A restart before the send acknowledgement must not leave a starting PTY without its task.
        self.await_start(&id, &mut binding, &dispatch.task_spec, Instant::now() + self.options.startup_timeout).await?;
        self.store.finish_launch(Some(&dispatch.dispatch_id), &id)
    }

    async fn find_reserved(&self, work: &WorkerAttempt, core: &HcCoreSession, agent: WorkerAgent)
        -> WorkerResult<Option<(HcTerminal, TerminalFingerprint)>> {
        if core.host_id != work.host_id { return Ok(None); }
        if let Some(binding) = &work.fingerprint
            && crate::guard::core_mismatch(binding, core).is_some() { return Ok(None); }
        let attempt = Uuid::parse_str(&work.attempt_id).map_err(|_| WorkerError::InvalidInput("Invalid persisted attempt ID"))?;
        let name = terminal_name(attempt);
        let address = work.terminal_id.as_ref().unwrap_or(&name);
        let terminal = match self.hc.get(address).await {
            Ok(terminal) => terminal,
            Err(error) if error.is_missing() => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        if self.hc.core_session().await? != *core || terminal.label(ATTEMPT_LABEL) != Some(&work.attempt_id)
            || terminal.label(WORK_LABEL).is_some_and(|id| id != work.work_id) { return Ok(None); }
        let binding = match &work.fingerprint {
            Some(binding) if binding.expected_app == agent
                && crate::guard::fingerprint_mismatch(binding, &terminal).is_none() => binding.clone(),
            Some(_) => return Ok(None),
            None => bind_terminal_instance(core, &terminal, attempt, agent)?,
        };
        Ok(Some((terminal, binding)))
    }

    async fn stop_reserved(&self, id: &str, core: &HcCoreSession, agent: WorkerAgent, close_status: &str) -> WorkerResult<()> {
        let Some(work) = self.store.worker(id)? else { return Ok(()); };
        if blocked(&work).is_some() { return Ok(()); }
        let Some((terminal, binding)) = self.find_reserved(&work, core, agent).await? else {
            return Ok(());
        };
        if terminal.state.as_deref() == Some("finished") {
            return self.store.close_worker(id, close_status, None);
        }
        if terminal.state.as_deref() != Some("live") || is_attached(&terminal) { return Ok(()); }
        // A canceled launch may still be in its wrapper. The reservation, not its readiness,
        // identifies this terminal. An observed agent mismatch still blocks a signal.
        let unready = work.fingerprint.as_ref().is_none_or(|binding| binding.pid.is_none());
        let phase = if unready { GuardPhase::Starting } else { GuardPhase::Live };
        if crate::guard::agent_mismatch(agent, &terminal, phase)
            .is_some_and(|reason| reason != Mismatch::Starting) { return Ok(()); }
        if binding.pid.is_some_and(|pid| terminal.foreground.as_ref().and_then(|fg| fg.pid) != Some(pid)) {
            return Ok(());
        }
        if self.issue(id, |_, _| Ok(true), || self.hc.kill(&binding.terminal_name)).await? == WorkerAction::Ok {
            self.store.close_worker(id, close_status, None)?;
        }
        Ok(())
    }

    pub(crate) async fn stop_settled(&self, dispatch: &DispatchRecord) -> WorkerResult<()> {
        let Some(id) = &dispatch.work_id else { return Ok(()); };
        // A starting launch holds the lock until its late CLI completion has been handled.
        // Cancel is already committed in SQLite, so a contended lock can wait for the next tick.
        let Some(_guard) = self.try_lock_work(id)? else { return Ok(()); };
        let Some(work) = self.store.worker(id)? else { return Ok(()); };
        if blocked(&work).is_some() || work.reap_phase.is_some()
            || dispatch.current_attempt_id.as_deref() != Some(&work.attempt_id) { return Ok(()); }
        let core = self.hc.core_session().await?;
        let agent = dispatch.target_agent.as_deref().unwrap_or("codex").parse()?;
        self.stop_reserved(id, &core, agent, "stopped").await
    }

    pub async fn inspect_worker(&self, id: &str) -> WorkerResult<WorkerInspection> {
        let _guard = self.lock_work(id).await?;
        self.authorize(id, GuardPhase::Live).await
    }

    pub(crate) async fn authorize(&self, id: &str, phase: GuardPhase) -> WorkerResult<WorkerInspection> {
        let work = match self.store.worker(id)? {
            Some(work) => work,
            None => return Ok(WorkerInspection::Blocked(WorkerAction::Closed)),
        };
        if let Some(reason) = blocked(&work) { return Ok(WorkerInspection::Blocked(reason)); }
        let Some(fingerprint) = work.fingerprint.filter(|_| work.reap_phase.is_none() || phase == GuardPhase::ReapFinished) else {
            return Ok(WorkerInspection::Blocked(WorkerAction::Unavailable));
        };
        let result = inspect_terminal_instance(&*self.hc, &fingerprint, phase).await;
        Ok(match result {
            GuardResult::Ok(terminal) => WorkerInspection::Ready { terminal, fingerprint },
            GuardResult::StaleSession(reason) => {
                self.store.close_worker(id, "stale_session", Some(reason))?;
                WorkerInspection::Blocked(WorkerAction::StaleSession { reason })
            }
            GuardResult::Unavailable => WorkerInspection::Blocked(WorkerAction::Unavailable),
        })
    }

    pub async fn send(&self, id: &str, text: &str) -> WorkerResult<WorkerAction> {
        self.send_inner(id, text, false).await
    }

    pub(crate) async fn send_if_idle(&self, id: &str, text: &str) -> WorkerResult<WorkerAction> {
        self.send_inner(id, text, true).await
    }

    async fn send_inner(&self, id: &str, text: &str, idle: bool) -> WorkerResult<WorkerAction> {
        crate::trim_text(text, 128_000)?;
        let text = self.store.clean(text);
        let _guard = self.lock_work(id).await?;
        let fingerprint = match self.authorize(id, GuardPhase::Live).await? {
            WorkerInspection::Ready { fingerprint, .. } => fingerprint,
            WorkerInspection::Blocked(reason) => return Ok(reason),
        };
        let result = self.issue(id, |conn, work| {
            let allowed: bool = conn.query_row("SELECT NOT EXISTS(SELECT 1 FROM bot_run_dispatches d
                WHERE d.work_id = ? AND d.status NOT IN ('running','waiting_for_input'))", [&work.work_id], |row| row.get(0))?;
            Ok(allowed)
        }, || if idle { self.hc.send_if_idle(&fingerprint.terminal_id, &text) }
            else { self.hc.send(&fingerprint.terminal_id, &text) }).await?;
        if result == WorkerAction::Ok { self.store.touch_worker(id)?; }
        Ok(result)
    }

    pub async fn stop(&self, id: &str) -> WorkerResult<WorkerAction> {
        let _guard = self.lock_work(id).await?;
        let fingerprint = match self.authorize(id, GuardPhase::Live).await? {
            WorkerInspection::Ready { fingerprint, .. } => fingerprint,
            WorkerInspection::Blocked(reason) => return Ok(reason),
        };
        let result = self.issue(id, |_, _| Ok(true), || self.hc.kill(&fingerprint.terminal_name)).await?;
        if result == WorkerAction::Ok { self.store.close_worker(id, "stopped", None)?; }
        Ok(result)
    }

    pub(crate) async fn issue<'a>(
        &self, id: &str, allow: impl FnOnce(&rusqlite::Connection, &WorkerAttempt) -> WorkerResult<bool>,
        command: impl FnOnce() -> HcFuture<'a, ()>,
    ) -> WorkerResult<WorkerAction> {
        let pending = self.store.immediate(|tx| {
            let Some(work) = WorkerAttempt::in_db(tx, id)? else { return Ok(Err(WorkerAction::Closed)); };
            if let Some(reason) = blocked(&work) { return Ok(Err(reason)); }
            if !allow(tx, &work)? { return Ok(Err(WorkerAction::Closed)); }
            Ok(Ok(command()))
        })?;
        let pending = match pending { Ok(pending) => pending, Err(blocked) => return Ok(blocked) };
        match pending.await {
            Ok(()) => Ok(WorkerAction::Ok),
            Err(error) if error.is_missing() => {
                self.store.close_worker(id, "stale_session", Some(Mismatch::TerminalMissing))?;
                Ok(WorkerAction::StaleSession { reason: Mismatch::TerminalMissing })
            }
            Err(_) => Ok(WorkerAction::Unavailable),
        }
    }
}

async fn startup_step<T>(deadline: Instant, task: impl Future<Output = T>) -> WorkerResult<T> {
    timeout_at(deadline, task).await.map_err(|_| WorkerError::Unavailable("Worker startup timed out"))
}

pub(crate) fn blocked(work: &WorkerAttempt) -> Option<WorkerAction> {
    if let Some(reason) = work.stale_reason { return Some(WorkerAction::StaleSession { reason }); }
    if !work.current || work.closed_at.is_some() { return Some(WorkerAction::Closed); }
    work.human_kept.then_some(WorkerAction::HumanKept)
}

pub(crate) fn is_attached(terminal: &HcTerminal) -> bool {
    ["herdr.tab", "herdr.space"].into_iter().any(|label| terminal.label(label).is_some_and(|value| !value.is_empty()))
}
