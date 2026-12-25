use herdr_bot_core::{append_event_in, ensure_run_summary_turn_in_tx};
use herdr_bot_protocol::{DispatchRecord, RunRecord, WorkerKeepRequest, WorkerKeepResponse};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::dispatch_record::{TerminalDispatchStatus, dispatch_row, get_dispatch, get_run, is_terminal, rows, run_row};
use crate::protocol::{WorkerEvent, WorkerEventKind, truncate_utf16};
use crate::run_store::RunStore;
use crate::{WorkerError, WorkerResult, valid_id};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventOutcome {
    Applied,
    Duplicate,
    AuditLate,
    RejectedQuestion,
}

impl RunStore {
    pub fn apply_worker_event(&self, dispatch_id: &str, attempt: &str, mut event: WorkerEvent)
        -> WorkerResult<EventOutcome> {
        event.validate()?;
        event.redact(self.secrets());
        let now = self.now();
        let outcome = self.immediate(|tx| {
            let Some(dispatch) = get_dispatch(tx, dispatch_id)? else { return Ok(EventOutcome::AuditLate); };
            let duplicate: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM bot_run_events WHERE attempt_id = ? AND event_id = ?)",
                params![attempt, event.event_id], |row| row.get(0),
            )?;
            if duplicate { return Ok(EventOutcome::Duplicate); }

            let mut payload = serde_json::to_value(&event)?;
            if dispatch.current_attempt_id.as_deref() != Some(attempt)
                || !matches!(dispatch.status.as_str(), "running" | "waiting_for_input") {
                payload["original_kind"] = json!(event.kind);
                payload["dispatch_status"] = json!(dispatch.status);
                insert_event(tx, dispatch_id, attempt, &event.event_id, event.seq, "audit_late", &payload, now)?;
                return Ok(EventOutcome::AuditLate);
            }
            let run = get_run(tx, &dispatch.run_id)?.ok_or(WorkerError::NotFound("run_not_found"))?;
            if event.kind == WorkerEventKind::Done {
                insert_event(tx, dispatch_id, attempt, &event.event_id, event.seq, "done", &payload, now)?;
                let mut result = json!({"status": "done", "text": event.text, "event_id": event.event_id});
                if let Some(diff) = &event.diff_summary { result["diff_summary"] = json!(diff); }
                settle_in_tx(tx, dispatch_id, Some(attempt), TerminalDispatchStatus::Done, Some(&result), now)?;
                append_event_in(tx, &run.origin_chat_id, Some(&run.origin_turn_id), "run_update", &json!({
                    "run_id": run.run_id, "dispatch_id": dispatch_id, "title": dispatch.title,
                    "status": "done", "summary": truncate_utf16(&event.text, 280),
                }), self.secrets())?;
                return Ok(EventOutcome::Applied);
            }

            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM bot_run_questions WHERE event_id = ?
                    OR (dispatch_id = ? AND status = 'open'))", params![event.event_id, dispatch_id], |row| row.get(0),
            )?;
            if exists {
                payload["rejected"] = json!("open_question_exists");
                insert_event(tx, dispatch_id, attempt, &event.event_id, event.seq, "audit_late", &payload, now)?;
                return Ok(EventOutcome::RejectedQuestion);
            }
            insert_event(tx, dispatch_id, attempt, &event.event_id, event.seq, event.kind.as_str(), &payload, now)?;
            self.open_question(tx, &run, &dispatch, attempt, &event, now)?;
            Ok(EventOutcome::Applied)
        })?;
        if outcome == EventOutcome::Applied { self.notify(); }
        Ok(outcome)
    }

    pub fn settle_dispatch(
        &self, dispatch_id: &str, attempt: Option<&str>, status: TerminalDispatchStatus, result: Option<&Value>,
    ) -> WorkerResult<Option<DispatchRecord>> {
        let result = result.map(|value| herdr_bot_core::redact_json(value, self.secrets()));
        self.immediate(|tx| settle_in_tx(tx, dispatch_id, attempt, status, result.as_ref(), self.now()))
    }

    pub fn keep_worker(&self, input: &WorkerKeepRequest) -> WorkerResult<WorkerKeepResponse> {
        let terminal = input.terminal_id.trim();
        let work_id = input.work_id.as_deref().map(str::trim);
        if !valid_id(terminal) || work_id.is_some_and(|id| !valid_id(id)) {
            return Err(WorkerError::InvalidInput("Invalid terminal_id or work_id"));
        }
        self.immediate(|tx| {
            let id = resolve_keep_target(tx, terminal, work_id)?;
            tx.execute("UPDATE bot_work SET human_kept = 1 WHERE work_id = ?", [&id])?;
            let dispatch = tx.query_row(
                "SELECT * FROM bot_run_dispatches WHERE work_id = ?", [&id], dispatch_row,
            ).optional()?;
            let status = if let Some(dispatch) = dispatch {
                let now = self.now();
                if let Some(attempt) = &dispatch.current_attempt_id {
                    let event_id = format!("keep_{}", &Uuid::new_v4().simple().to_string()[..12]);
                    insert_event(tx, &dispatch.dispatch_id, attempt, &event_id, next_event_seq(tx, attempt)?,
                        "keep", &json!({"work_id": id, "terminal_id": terminal, "prior_status": dispatch.status}), now)?;
                }
                if is_terminal(&dispatch.status) {
                    Some(dispatch.status)
                } else {
                    set_terminal(tx, &dispatch.dispatch_id, None, TerminalDispatchStatus::TakenOver,
                        Some(&json!({"status": "taken_over", "work_id": id, "terminal_id": terminal})), now)?;
                    dismiss_questions(tx, &dispatch.dispatch_id)?;
                    ensure_run_summary_turn_in_tx(tx, &dispatch.run_id, now)?;
                    Some("taken_over".to_string())
                }
            } else {
                None
            };
            Ok(WorkerKeepResponse { ok: true, terminal_id: Some(terminal.to_owned()), work_id: Some(id),
                human_kept: Some(1), updated: 1, dispatch_status: status, ..Default::default() })
        })
    }

    pub fn cancel_dispatch(&self, id: &str, bot_scope: Option<&str>) -> WorkerResult<DispatchRecord> {
        if !valid_id(id) { return Err(WorkerError::InvalidInput("Invalid dispatch_id")); }
        self.immediate(|tx| {
            let dispatch = get_dispatch(tx, id)?.ok_or(WorkerError::NotFound("dispatch_not_found"))?;
            if let Some(bot_id) = bot_scope
                && !get_run(tx, &dispatch.run_id)?.is_some_and(|run| run.initiator_bot_id == bot_id) {
                return Err(WorkerError::NotFound("dispatch_not_found"));
            }
            let now = self.now();
            let updated = cancel_in_tx(tx, &dispatch, now, "canceled")?;
            ensure_run_summary_turn_in_tx(tx, &dispatch.run_id, now)?;
            Ok(updated)
        })
    }

    pub fn cancel_run(&self, id: &str, bot_scope: Option<&str>) -> WorkerResult<(RunRecord, Vec<DispatchRecord>)> {
        if !valid_id(id) { return Err(WorkerError::InvalidInput("Invalid run_id")); }
        let result = self.immediate(|tx| {
            let run = get_run(tx, id)?.filter(|run| bot_scope.is_none_or(|bot| bot == run.initiator_bot_id))
                .ok_or(WorkerError::NotFound("run_not_found"))?;
            if !matches!(run.status.as_str(), "running" | "synthesizing") {
                return Err(WorkerError::Conflict("already_settled"));
            }
            let now = self.now();
            let mut dispatches = rows(tx, "SELECT * FROM bot_run_dispatches WHERE run_id = ? ORDER BY seq", [id], dispatch_row)?;
            for dispatch in &mut dispatches {
                if !is_terminal(&dispatch.status) { *dispatch = cancel_in_tx(tx, dispatch, now, "run_canceled")?; }
            }
            if let Some(turn) = &run.summary_turn_id {
                let chat: Option<String> = tx.query_row(
                    "UPDATE chat_turns SET status = 'interrupted', completed_at = ?
                     WHERE turn_id = ? AND turn_kind = 'run_summary' AND status = 'queued' RETURNING chat_id",
                    params![now, turn], |row| row.get(0),
                ).optional()?;
                if let Some(chat) = chat {
                    append_event_in(tx, &chat, Some(turn), "turn_done", &json!({
                        "run_id": id, "turn_kind": "run_summary", "status": "interrupted", "error": "Run canceled",
                    }), self.secrets())?;
                }
            }
            let run = tx.query_row(
                "UPDATE bot_runs SET status = 'canceled', updated_at = ?1, completed_at = ?1 WHERE run_id = ?2 RETURNING *",
                params![now, id], run_row,
            )?;
            Ok((run, dispatches))
        })?;
        self.notify();
        Ok(result)
    }
}

pub(crate) fn resolve_keep_target(tx: &Connection, terminal: &str, work: Option<&str>) -> WorkerResult<String> {
    if let Some(work) = work {
        let active: Option<bool> = tx.query_row(
            "SELECT w.current = 1 AND w.closed_at IS NULL AND a.reap_phase IS NULL FROM bot_work w
             LEFT JOIN bot_worker_attempts a USING(work_id) WHERE w.terminal_id = ? AND w.work_id = ?",
            params![terminal, work], |row| row.get(0),
        ).optional()?;
        return match active {
            Some(true) => Ok(work.to_string()),
            Some(false) => Err(WorkerError::Conflict("closed")),
            None => Err(WorkerError::NotFound("not_found")),
        };
    }
    let ids = rows(tx,
        "SELECT w.work_id FROM bot_work w LEFT JOIN bot_worker_attempts a USING(work_id)
         WHERE w.terminal_id = ? AND w.current = 1 AND w.closed_at IS NULL AND a.reap_phase IS NULL LIMIT 2",
        [terminal], |row| row.get::<_, String>(0),
    )?;
    match ids.as_slice() {
        [id] => Ok(id.clone()),
        [] => {
            let any: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM bot_work WHERE terminal_id = ?)",
                [terminal], |row| row.get(0))?;
            if any { Err(WorkerError::Conflict("closed")) } else { Err(WorkerError::NotFound("not_found")) }
        }
        _ => Err(WorkerError::Conflict("ambiguous_terminal")),
    }
}

fn cancel_in_tx(tx: &Connection, dispatch: &DispatchRecord, now: u64, reason: &str) -> WorkerResult<DispatchRecord> {
    let kept = human_kept(tx, dispatch.work_id.as_deref())?;
    let (status, reason) = if kept { (TerminalDispatchStatus::TakenOver, "human_kept") }
        else { (TerminalDispatchStatus::Canceled, reason) };
    let updated = set_terminal(tx, &dispatch.dispatch_id, None, status,
        Some(&json!({"status": status, "reason": reason})), now)?
        .ok_or(WorkerError::Conflict("already_settled"))?;
    dismiss_questions(tx, &dispatch.dispatch_id)?;
    Ok(updated)
}

pub(crate) fn human_kept(tx: &Connection, work_id: Option<&str>) -> WorkerResult<bool> {
    Ok(tx.query_row("SELECT human_kept FROM bot_work WHERE work_id = ?", [work_id], |row| row.get(0))
        .optional()?.unwrap_or(false))
}

pub(crate) fn settle_in_tx(
    tx: &Connection, id: &str, attempt: Option<&str>, status: TerminalDispatchStatus,
    result: Option<&Value>, now: u64,
) -> WorkerResult<Option<DispatchRecord>> {
    let mut status = status;
    if let Some(dispatch) = get_dispatch(tx, id)? && human_kept(tx, dispatch.work_id.as_deref())? {
        status = TerminalDispatchStatus::TakenOver;
    }
    let updated = set_terminal(tx, id, attempt, status, result, now)?;
    if let Some(dispatch) = &updated {
        dismiss_questions(tx, id)?;
        if status != TerminalDispatchStatus::TakenOver {
            let item_status = if status == TerminalDispatchStatus::Done { "done" } else { "canceled" };
            tx.execute(
                "UPDATE bot_items SET status = ?, mail_state = 'sent', version = version + 1, updated_at = ?
                 WHERE item_id = ? AND (status IN ('working','waiting','needs_you') OR ? = 'done')",
                params![item_status, now, dispatch.work_id, item_status],
            )?;
        }
        ensure_run_summary_turn_in_tx(tx, &dispatch.run_id, now)?;
    }
    Ok(updated)
}

fn set_terminal(
    tx: &Connection, id: &str, attempt: Option<&str>, status: TerminalDispatchStatus,
    result: Option<&Value>, now: u64,
) -> WorkerResult<Option<DispatchRecord>> {
    Ok(tx.query_row(
        "UPDATE bot_run_dispatches SET status = ?1, result_json = COALESCE(?2, result_json), settled_at = ?3, updated_at = ?3
         WHERE dispatch_id = ?4 AND status IN ('queued','starting','running','waiting_for_input')
           AND (?5 IS NULL OR current_attempt_id = ?5) RETURNING *",
        params![status.as_str(), result.map(Value::to_string), now, id, attempt], dispatch_row,
    ).optional()?)
}

pub(crate) fn dismiss_questions(tx: &Connection, dispatch: &str) -> rusqlite::Result<()> {
    tx.execute("UPDATE bot_run_questions SET status = 'dismissed', version = version + 1 WHERE dispatch_id = ? AND status = 'open'",
        [dispatch])?;
    Ok(())
}

pub(crate) fn next_event_seq(tx: &Connection, attempt: &str) -> rusqlite::Result<u64> {
    tx.query_row("SELECT COALESCE(MAX(seq), 0) + 1 FROM bot_run_events WHERE attempt_id = ?", [attempt], |row| row.get(0))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_event(
    tx: &Connection, dispatch: &str, attempt: &str, id: &str, seq: u64, kind: &str, payload: &Value, now: u64,
) -> rusqlite::Result<()> {
    tx.execute("INSERT INTO bot_run_events(attempt_id, event_id, dispatch_id, seq, kind, payload_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)", params![attempt, id, dispatch, seq, kind, payload.to_string(), now])?;
    Ok(())
}
