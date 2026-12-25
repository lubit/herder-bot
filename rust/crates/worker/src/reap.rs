use std::fs;
use std::io::ErrorKind;

use crate::attempt_dir::AttemptDirectory;
use crate::dispatch_record::WorkerAttempt;
use crate::dispatcher::{WorkerAction, WorkerDispatcher, WorkerInspection, blocked, is_attached};
use crate::guard::{GuardPhase, GuardResult, Mismatch, inspect_terminal_instance};
use crate::worker_storage::may_reap;
use crate::worktree::remove_worktree;
use crate::WorkerResult;

impl WorkerDispatcher {
    /// A zero TTL disables new idle reaps. Previously killed Workers still finish cleanup.
    pub async fn reap_idle_workers(&self, now: u64, idle_ttl_ms: u64) -> WorkerResult<Vec<String>> {
        let cutoff = (idle_ttl_ms > 0).then(|| now.saturating_sub(idle_ttl_ms));
        let mut reaped = Vec::new();
        for work in self.store.idle_workers(cutoff)? {
            match self.reap_one(&work.work_id, cutoff).await {
                Ok(true) => reaped.push(work.work_id),
                Ok(false) => {},
                Err(error) => eprintln!("[herdr-bot] Worker reap: {}", self.store.clean(&error.to_string())),
            }
        }
        Ok(reaped)
    }

    async fn reap_one(&self, id: &str, cutoff: Option<u64>) -> WorkerResult<bool> {
        let Some(_guard) = self.try_lock_work(id)? else { return Ok(false); };
        let Some(mut work) = self.store.worker(id)? else { return Ok(false); };
        if blocked(&work).is_some() || !self.may_reap(&work)? { return Ok(false); }
        if work.reap_phase.is_none() {
            let Some(cutoff) = cutoff else { return Ok(false); };
            let WorkerInspection::Ready { terminal, fingerprint } = self.authorize(id, GuardPhase::Live).await?
                else { return Ok(false); };
            let last_active = work.last_activity_at.max(terminal.status_ms.or(terminal.created_ms).unwrap_or(0));
            if is_attached(&terminal) || !matches!(terminal.status_state(), Some("idle" | "done")) || last_active > cutoff {
                return Ok(false);
            }
            let killed = self.issue(id, |conn, work| Ok(may_reap(conn, work)? && !has_reply(work)?),
                || self.hc.kill(&fingerprint.terminal_name)).await?;
            if killed != WorkerAction::Ok { return Ok(false); }
            self.store.update_reap_phase(id, "killed")?;
            work.reap_phase = Some("killed".into());
        }
        if work.reap_phase.as_deref() == Some("killed") {
            if !self.may_reap(&work)? { return Ok(false); }
            let Some(fingerprint) = &work.fingerprint else { return Ok(false); };
            match inspect_terminal_instance(&*self.hc, fingerprint, GuardPhase::ReapFinished).await {
                GuardResult::Ok(terminal) if !is_attached(&terminal) => {
                    let removed = self.issue(id, |conn, work| Ok(may_reap(conn, work)? && !has_reply(work)?),
                        || self.hc.rm(&fingerprint.terminal_name)).await?;
                    if removed != WorkerAction::Ok { return Ok(false); }
                }
                // The guarded kill was recorded, but the removal may already have been completed.
                GuardResult::StaleSession(Mismatch::TerminalMissing) => {},
                GuardResult::StaleSession(reason) => {
                    self.store.close_worker(id, "stale_session", Some(reason))?;
                    return Ok(false);
                }
                _ => return Ok(false),
            }
            self.store.update_reap_phase(id, "removed")?;
        }
        if !self.may_reap(&work)? { return Ok(false); }
        let removed = match fs::symlink_metadata(&work.worktree_path) {
            Err(error) if error.kind() == ErrorKind::NotFound => true,
            _ => remove_worktree(&work.repo_path, &work.worktree_path).await.is_ok(),
        };
        self.store.close_worker(id, if removed { "reaped" } else { "worktree_retained" }, None)?;
        Ok(removed)
    }

    fn may_reap(&self, work: &WorkerAttempt) -> WorkerResult<bool> {
        self.store.read(|conn| Ok(may_reap(conn, work)? && !has_reply(work)?))
    }
}

fn has_reply(work: &WorkerAttempt) -> WorkerResult<bool> {
    let Some(identity) = &work.attempt_identity else { return Ok(true); };
    let directory = AttemptDirectory::open(&work.attempt_path, Some(identity))?;
    Ok(!directory.event_names()?.is_empty() || (work.reply_identity.is_none()
        && directory.path().join("reply.json").symlink_metadata().is_ok()))
}
