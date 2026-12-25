use herdr_bot_core::append_event_in;
use herdr_bot_protocol::{DispatchRecord, QuestionView, RunAnswerRequest, RunRecord};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;
use uuid::Uuid;

use crate::dispatch_record::{TerminalDispatchStatus, get_dispatch, question_row, rows};
use crate::protocol::{MAX_SAFE_INTEGER, WorkerEvent, truncate_utf16};
use crate::run_store::RunStore;
use crate::run_transitions::{insert_event, next_event_seq, settle_in_tx};
use crate::{WorkerError, WorkerResult, trim_text, valid_id};

impl RunStore {
    pub fn get_question(&self, reference: &str) -> WorkerResult<Option<QuestionView>> {
        self.read(|conn| Ok(find_question(conn, reference)?))
    }

    pub fn answer_question(&self, request: &RunAnswerRequest, answered_by: &str) -> WorkerResult<QuestionView> {
        if !valid_id(&request.question_id) || !(1..=MAX_SAFE_INTEGER).contains(&request.version) {
            return Err(WorkerError::InvalidInput("Invalid question_id or version"));
        }
        let (field, answer) = match (&request.choice, &request.text) {
            (Some(choice), None) => ("choice", trim_text(choice, 256)?),
            (None, Some(text)) => ("text", trim_text(text, 8_000)?),
            _ => return Err(WorkerError::InvalidInput("Provide exactly one of choice or text")),
        };
        self.immediate(|tx| {
            let question = find_question(tx, &request.question_id)?.ok_or(WorkerError::NotFound("question_not_found"))?;
            let conflict = || WorkerError::VersionConflict { status: question.status.clone(), version: question.version };
            if question.status != "open" || question.version != request.version { return Err(conflict()); }
            let dispatch = get_dispatch(tx, &question.dispatch_id)?.filter(|dispatch| {
                dispatch.status == "waiting_for_input" && dispatch.current_attempt_id.as_deref() == Some(&question.attempt_id)
            }).ok_or_else(conflict)?;
            if (field == "choice" && !question.choices.iter().any(|choice| choice == answer))
                || (field == "text" && question.allow_text == 0) {
                return Err(WorkerError::InvalidAnswer);
            }
            let answer = self.clean(answer);
            let answered_by = self.clean(answered_by);
            let answered_by = truncate_utf16(&answered_by, 128);
            let now = self.now();
            let updated = tx.query_row(
                "UPDATE bot_run_questions SET status = 'answered', answer_text = ?, answered_by = ?,
                    version = version + 1, delivered_at = NULL, answered_at = ?
                 WHERE question_id = ? AND status = 'open' AND version = ? RETURNING rowid, *",
                params![answer, answered_by, now, question.question_id, request.version], question_row,
            ).optional()?.ok_or_else(conflict)?;
            let mut payload = json!({"question_id": updated.question_id, "target_event_id": question.event_id,
                "answered_by": answered_by, "version": updated.version});
            payload[field] = json!(answer);
            insert_event(tx, &question.dispatch_id, &question.attempt_id,
                &format!("ans_{}_v{}", question.event_id, updated.version), next_event_seq(tx, &question.attempt_id)?,
                "answer", &payload, now)?;
            tx.execute("UPDATE bot_run_dispatches SET status = 'running', updated_at = ? WHERE dispatch_id = ?",
                params![now, dispatch.dispatch_id])?;
            tx.execute("UPDATE bot_items SET status = 'working', version = version + 1, updated_at = ?
                        WHERE item_id = ? AND status = 'needs_you'", params![now, dispatch.work_id])?;
            Ok(updated)
        })
    }

    pub fn list_undelivered_answers(&self) -> WorkerResult<Vec<QuestionView>> {
        self.read(|conn| Ok(rows(conn, "SELECT rowid, * FROM bot_run_questions
            WHERE status = 'answered' AND delivered_at IS NULL ORDER BY answered_at, rowid", [], question_row)?))
    }

    pub fn record_answer_delivery(&self, id: &str, version: u64, delivered_at: Option<u64>) -> WorkerResult<bool> {
        self.immediate(|tx| Ok(tx.execute(
            "UPDATE bot_run_questions SET delivery_attempts = delivery_attempts + 1, delivered_at = COALESCE(?, delivered_at)
             WHERE question_id = ? AND version = ? AND status = 'answered' AND delivered_at IS NULL",
            params![delivered_at, id, version],
        )? == 1))
    }

    pub fn expire_questions(&self, now: u64) -> WorkerResult<Vec<QuestionView>> {
        self.immediate(|tx| {
            let expired = rows(tx,
                "UPDATE bot_run_questions SET status = 'expired', version = version + 1
                 WHERE status = 'open' AND expires_at IS NOT NULL AND expires_at <= ? RETURNING rowid, *",
                [now], question_row,
            )?;
            for question in &expired {
                let dispatch = get_dispatch(tx, &question.dispatch_id)?;
                if dispatch.is_some_and(|dispatch| dispatch.status == "waiting_for_input") {
                    settle_in_tx(tx, &question.dispatch_id, Some(&question.attempt_id), TerminalDispatchStatus::TimedOut,
                        Some(&json!({"status": "timed_out", "reason": "question_expired", "question_id": question.question_id})), now)?;
                }
            }
            Ok(expired)
        })
    }

    pub(crate) fn open_question(
        &self, tx: &Connection, run: &RunRecord, dispatch: &DispatchRecord,
        attempt: &str, event: &WorkerEvent, now: u64,
    ) -> WorkerResult<()> {
        let choices = event.choices.as_deref().unwrap_or_default();
        let allow_text = choices.is_empty() || event.allow_text == Some(true);
        let question = tx.query_row(
            "INSERT INTO bot_run_questions(question_id, dispatch_id, attempt_id, event_id, kind,
                prompt, choices_json, allow_text, status, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?) RETURNING rowid, *",
            params![format!("q_{}", Uuid::new_v4()), dispatch.dispatch_id, attempt, event.event_id,
                event.kind.as_str(), event.text, (!choices.is_empty()).then(|| json!(choices).to_string()),
                allow_text, self.question_expires_at(now), now], question_row,
        )?;
        tx.execute("UPDATE bot_run_dispatches SET status = 'waiting_for_input', updated_at = ? WHERE dispatch_id = ?",
            params![now, dispatch.dispatch_id])?;
        let terminal: Option<String> = tx.query_row("SELECT terminal_id FROM bot_work WHERE work_id = ?",
            [&dispatch.work_id], |row| row.get(0)).optional()?.flatten();
        tx.execute("UPDATE bot_items SET status = 'needs_you', mail_state = 'sent', version = version + 1,
                    updated_at = ? WHERE item_id = ?", params![now, dispatch.work_id])?;
        append_event_in(tx, &run.origin_chat_id, Some(&run.origin_turn_id), "worker_card", &json!({
            "run_id": run.run_id, "dispatch_id": dispatch.dispatch_id, "work_id": dispatch.work_id,
            "terminal_id": terminal, "title": dispatch.title, "status": "needs_you", "needs_you": true,
            "question_id": question.question_id, "short_id": question.short_id, "event_id": event.event_id,
            "kind": event.kind, "prompt": event.text, "summary": event.text, "choices": choices,
            "allow_text": allow_text, "version": question.version,
        }), self.secrets())?;
        Ok(())
    }
}

fn find_question(conn: &Connection, reference: &str) -> rusqlite::Result<Option<QuestionView>> {
    let reference = reference.trim();
    if let Some(short) = reference.strip_prefix(['Q', 'q']).filter(|id| {
        !id.is_empty() && id.bytes().all(|value| value.is_ascii_digit())
    }) {
        let Ok(row_id) = short.parse::<i64>() else { return Ok(None); };
        conn.query_row("SELECT rowid, * FROM bot_run_questions WHERE rowid = ?", [row_id], question_row).optional()
    } else {
        conn.query_row("SELECT rowid, * FROM bot_run_questions WHERE question_id = ?", [reference], question_row).optional()
    }
}
