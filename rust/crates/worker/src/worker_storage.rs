use herdr_bot_core::append_event_in;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;

use crate::dispatch_record::{TerminalDispatchStatus, WORKER_ROWS, WorkerAttempt, rows};
use crate::guard::{Mismatch, TerminalFingerprint};
use crate::launch::{LaunchPlan, WorkerTask};
use crate::protocol::truncate_utf16;
use crate::run_store::{RunStore, assert_can_orchestrate, bind_worker_in_tx};
use crate::run_transitions::settle_in_tx;
use crate::worktree::path_text;
use crate::{WorkerError, WorkerResult};

impl RunStore {
    pub(crate) fn reserve_worker(&self, task: &WorkerTask, plan: &LaunchPlan, host_id: &str) -> WorkerResult<u64> {
        self.immediate(|tx| {
            let owner: String = tx.query_row("SELECT bot_id FROM chats WHERE chat_id = ?", [&task.chat_id], |row| row.get(0))
                .optional()?.ok_or(WorkerError::NotFound("Worker chat not found"))?;
            if owner != task.bot_id { return Err(WorkerError::Conflict("Worker Bot does not match the chat owner")); }
            let attempt = task.attempt_id.to_string();
            if let Some(run) = &task.run_tag {
                let claimed: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM bot_run_dispatches d JOIN bot_runs r USING(run_id)
                       WHERE d.dispatch_id = ? AND d.current_attempt_id = ? AND d.status = 'starting'
                         AND d.work_id IS NULL AND r.run_id = ? AND r.status = 'running'
                         AND r.initiator_bot_id = ? AND r.origin_chat_id = ?)",
                    params![task.external_id, attempt, run, owner, task.chat_id], |row| row.get(0),
                )?;
                if !claimed { return Err(WorkerError::Conflict("Worker dispatch is no longer claimed")); }
            } else {
                assert_can_orchestrate(tx, &task.chat_id)?;
            }
            let (generation, active): (u64, bool) = tx.query_row(
                "SELECT COALESCE(MAX(generation), 0) + 1, COALESCE(MAX(current = 1 AND closed_at IS NULL), 0)
                 FROM bot_work WHERE source = ? AND external_id = ?", params![task.source(), task.external_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            if active { return Err(WorkerError::Conflict("An active generation already exists for this work")); }
            let now = self.now();
            tx.execute(
                "INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                params![plan.work_id, task.source(), task.external_id, generation, plan.run_id.to_string(), attempt, host_id, now],
            )?;
            tx.execute(
                "INSERT INTO bot_worker_attempts(work_id, chat_id, repo_path, worktree_path, attempt_path, last_activity_at)
                 VALUES (?, ?, ?, ?, ?, ?)",
                params![plan.work_id, task.chat_id, path_text(&plan.tree.repo)?, path_text(&plan.worktree_path)?, path_text(&plan.attempt_path)?, now],
            )?;
            let summary = self.clean(&task.task_spec);
            let payload = json!({"work_id": plan.work_id, "branch": plan.branch, "agent": task.agent,
                "repo": self.clean(&plan.tree.repo.file_name().unwrap_or_default().to_string_lossy()),
                "summary": truncate_utf16(&summary, 512)});
            tx.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
                 VALUES (?1, ?2, 'task', 'working', ?3, ?4, ?5, ?5)",
                params![plan.work_id, task.chat_id, self.clean(&task.title), payload.to_string(), now],
            )?;
            if task.run_tag.is_some() {
                tx.execute("UPDATE bot_run_dispatches SET work_id = ? WHERE dispatch_id = ?", params![plan.work_id, task.external_id])?;
            }
            Ok(generation)
        })
    }

    pub(crate) fn worker(&self, id: &str) -> WorkerResult<Option<WorkerAttempt>> {
        self.read(|conn| Ok(WorkerAttempt::in_db(conn, id)?))
    }

    pub(crate) fn worker_by_attempt(&self, attempt: &str) -> WorkerResult<Option<WorkerAttempt>> {
        self.read(|conn| Ok(conn.query_row(
            &format!("{WORKER_ROWS} WHERE w.attempt_id = ? AND w.current = 1 AND w.closed_at IS NULL"),
            [attempt], WorkerAttempt::from_row,
        ).optional()?))
    }

    pub(crate) fn open_independent_workers(&self) -> WorkerResult<Vec<WorkerAttempt>> {
        self.read(|conn| Ok(rows(conn, &format!(
            "{WORKER_ROWS} WHERE w.current = 1 AND w.closed_at IS NULL
              AND w.terminal_id IS NOT NULL AND a.fingerprint_json IS NOT NULL
              AND NOT EXISTS(SELECT 1 FROM bot_run_dispatches d WHERE d.work_id = w.work_id)
              ORDER BY w.created_at, w.work_id"), [], WorkerAttempt::from_row)?))
    }

    pub(crate) fn idle_workers(&self, cutoff: Option<u64>) -> WorkerResult<Vec<WorkerAttempt>> {
        self.read(|conn| Ok(rows(conn, &format!("{WORKER_ROWS} WHERE w.current = 1 AND w.closed_at IS NULL
            AND w.human_kept = 0 AND a.fingerprint_json IS NOT NULL
            AND (a.last_activity_at <= ? OR a.reap_phase IS NOT NULL)
            ORDER BY w.created_at, w.work_id"), [cutoff], WorkerAttempt::from_row)?))
    }

    pub(crate) fn seal_attempt(&self, id: &str, identity: &str) -> WorkerResult<()> {
        self.immediate(|tx| {
            tx.execute("UPDATE bot_worker_attempts SET attempt_identity = ? WHERE work_id = ?", params![identity, id])?;
            Ok(())
        })
    }

    pub(crate) fn persist_binding(&self, id: &str, binding: &TerminalFingerprint, now: u64) -> WorkerResult<bool> {
        self.immediate(|tx| {
            let Some(work) = WorkerAttempt::in_db(tx, id)? else { return Ok(false); };
            if work.attempt_id != binding.attempt_id || work.host_id != binding.host_id
                || work.fingerprint.as_ref().is_some_and(|existing| {
                    existing.terminal_id != binding.terminal_id || existing.instance_id != binding.instance_id
                }) {
                return Ok(false);
            }
            tx.execute("UPDATE bot_work SET terminal_id = ?, instance_id = ? WHERE work_id = ?",
                params![binding.terminal_id, binding.instance_id, id])?;
            tx.execute("UPDATE bot_worker_attempts SET attempt_identity = ?, fingerprint_json = ? WHERE work_id = ?",
                params![binding.attempt_identity, serde_json::to_string(binding)?, id])?;
            tx.execute("UPDATE bot_items SET payload_json = json_set(payload_json, '$.terminal_id', ?),
                        version = version + 1, updated_at = ? WHERE item_id = ?", params![binding.terminal_id, now, id])?;
            launch_allowed(tx, id)
        })
    }

    pub(crate) fn refresh_binding(&self, binding: &TerminalFingerprint, id: &str) -> WorkerResult<()> {
        self.immediate(|tx| {
            tx.execute("UPDATE bot_worker_attempts SET fingerprint_json = ? WHERE work_id = ?",
                params![serde_json::to_string(binding)?, id])?;
            Ok(())
        })
    }

    pub(crate) fn finish_launch(&self, dispatch: Option<&str>, id: &str) -> WorkerResult<bool> {
        let result = self.immediate(|tx| {
            let Some(work) = WorkerAttempt::in_db(tx, id)? else { return Ok(false); };
            if !launch_allowed(tx, id)? { return Ok(false); }
            let now = self.now();
            if let Some(dispatch) = dispatch
                && bind_worker_in_tx(tx, dispatch, &work.attempt_id, id, now)?.is_none() {
                return Ok(false);
            }
            tx.execute("UPDATE bot_worker_attempts SET last_activity_at = ? WHERE work_id = ?", params![now, id])?;
            self.worker_card(tx, &work, "working", None)?;
            Ok(true)
        })?;
        if result { self.notify(); }
        Ok(result)
    }

    pub(crate) fn touch_worker(&self, id: &str) -> WorkerResult<()> {
        self.immediate(|tx| {
            tx.execute("UPDATE bot_worker_attempts SET last_activity_at = ? WHERE work_id = ?", params![self.now(), id])?;
            Ok(())
        })
    }

    pub(crate) fn update_reap_phase(&self, id: &str, phase: &str) -> WorkerResult<()> {
        self.immediate(|tx| {
            tx.execute("UPDATE bot_worker_attempts SET reap_phase = ? WHERE work_id = ?", params![phase, id])?;
            Ok(())
        })
    }

    pub(crate) fn close_worker(&self, id: &str, status: &str, reason: Option<Mismatch>) -> WorkerResult<()> {
        let closed = self.immediate(|tx| {
            let now = self.now();
            let changed = tx.execute("UPDATE bot_work SET current = 0, closed_at = ?
                WHERE work_id = ? AND current = 1 AND closed_at IS NULL AND human_kept = 0", params![now, id])?;
            if changed == 0 { return Ok(false); }
            tx.execute("UPDATE bot_worker_attempts SET close_status = ?, stale_reason = ? WHERE work_id = ?",
                params![status, reason.map(Mismatch::as_str), id])?;
            tx.execute("UPDATE bot_items SET status = 'canceled', payload_json = json_set(payload_json, '$.close_status', ?),
                version = version + 1, updated_at = ? WHERE item_id = ? AND status IN ('working','waiting','needs_you')",
                params![status, now, id])?;
            let ids = rows(tx, "SELECT dispatch_id FROM bot_run_dispatches WHERE work_id = ?
                              AND status IN ('queued','starting','running','waiting_for_input')", [id], |row| row.get::<_, String>(0))?;
            let terminal = match status {
                "stopped" => TerminalDispatchStatus::Canceled,
                "reaped" | "worktree_retained" => TerminalDispatchStatus::TimedOut,
                _ => TerminalDispatchStatus::Failed,
            };
            let mut result = json!({"close_status": status});
            if let Some(reason) = reason { result["reason"] = json!(reason); }
            for dispatch in ids {
                settle_in_tx(tx, &dispatch, None, terminal, Some(&result), now)?;
            }
            if let Some(work) = WorkerAttempt::in_db(tx, id)? {
                self.worker_card(tx, &work, status, reason)?;
            }
            Ok(true)
        })?;
        if closed { self.notify(); }
        Ok(())
    }

    fn worker_card(&self, tx: &Connection, work: &WorkerAttempt, status: &str, reason: Option<Mismatch>) -> WorkerResult<()> {
        let mut payload = json!({"work_id": work.work_id, "terminal_id": work.terminal_id, "title": "Worker",
            "status": status, "repo": work.repo_path.file_name().unwrap_or_default().to_string_lossy(),
            "branch": format!("bot/{}", work.run_id), "human_kept": work.human_kept});
        if let Some(reason) = reason { payload["reason"] = json!(reason); }
        append_event_in(tx, &work.chat_id, None, "worker_card", &payload, self.secrets())?;
        Ok(())
    }
}

pub(crate) fn launch_allowed(tx: &Connection, id: &str) -> WorkerResult<bool> {
    Ok(tx.query_row("SELECT EXISTS(SELECT 1 FROM bot_work w WHERE w.work_id = ? AND w.current = 1
        AND w.closed_at IS NULL AND w.human_kept = 0 AND (w.source <> 'run' OR EXISTS (
            SELECT 1 FROM bot_run_dispatches d JOIN bot_runs r USING(run_id)
            WHERE d.dispatch_id = w.external_id AND d.work_id = w.work_id AND d.current_attempt_id = w.attempt_id
              AND d.status = 'starting' AND r.status = 'running')))", [id], |row| row.get(0))?)
}

pub(crate) fn may_reap(conn: &Connection, work: &WorkerAttempt) -> WorkerResult<bool> {
    let blocked: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM bot_run_dispatches WHERE work_id = ?1
          AND status IN ('starting','waiting_for_input')) OR EXISTS (
          SELECT 1 FROM bot_items WHERE item_id = ?1
          AND (status = 'needs_you' OR mail_state = 'owed')) OR EXISTS (
          SELECT 1 FROM bot_run_questions q JOIN bot_run_dispatches d USING(dispatch_id)
          WHERE d.work_id = ?1 AND q.status = 'answered' AND q.delivered_at IS NULL)",
        [&work.work_id], |row| row.get(0))?;
    Ok(!blocked)
}
