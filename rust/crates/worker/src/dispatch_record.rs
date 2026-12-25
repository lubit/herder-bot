use std::path::PathBuf;

use herdr_bot_protocol::{DispatchRecord, QuestionView, RunRecord};
use rusqlite::{Connection, OptionalExtension, Params, Row};
use serde::Serialize;

use crate::guard::{Mismatch, TerminalFingerprint};

pub(crate) fn rows<T>(
    conn: &Connection,
    sql: &str,
    params: impl Params,
    map: fn(&Row<'_>) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    conn.prepare(sql)?.query_map(params, map)?.collect()
}

pub(crate) fn run_row(row: &Row<'_>) -> rusqlite::Result<RunRecord> {
    Ok(RunRecord {
        run_id: row.get("run_id")?,
        initiator_bot_id: row.get("initiator_bot_id")?,
        origin_chat_id: row.get("origin_chat_id")?,
        origin_turn_id: row.get("origin_turn_id")?,
        origin_channel: row.get("origin_channel")?,
        objective: row.get("objective")?,
        delegation_depth: row.get("delegation_depth")?,
        status: row.get("status")?,
        summary_turn_id: row.get("summary_turn_id")?,
        summary_attempts: row.get("summary_attempts")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        completed_at: row.get("completed_at")?,
    })
}

pub(crate) fn dispatch_row(row: &Row<'_>) -> rusqlite::Result<DispatchRecord> {
    Ok(DispatchRecord {
        dispatch_id: row.get("dispatch_id")?,
        run_id: row.get("run_id")?,
        seq: row.get("seq")?,
        target_kind: row.get("target_kind")?,
        target_bot_id: row.get("target_bot_id")?,
        target_agent: row.get("target_agent")?,
        repo_path: row.get("repo_path")?,
        title: row.get("title")?,
        task_spec: row.get("task_spec")?,
        status: row.get("status")?,
        attempt_no: row.get("attempt_no")?,
        current_attempt_id: row.get("current_attempt_id")?,
        work_id: row.get("work_id")?,
        child_chat_id: row.get("child_chat_id")?,
        child_turn_id: row.get("child_turn_id")?,
        result_json: row.get("result_json")?,
        deadline_at: row.get("deadline_at")?,
        settled_at: row.get("settled_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

pub(crate) fn question_row(row: &Row<'_>) -> rusqlite::Result<QuestionView> {
    let choices_json: Option<String> = row.get("choices_json")?;
    let choices = match choices_json.as_deref().and_then(|json| serde_json::from_str(json).ok()) {
        Some(serde_json::Value::Array(values)) => values.iter()
            .filter_map(|value| value.as_str().map(str::to_owned)).collect(),
        _ => Vec::new(),
    };
    Ok(QuestionView {
        question_id: row.get("question_id")?,
        dispatch_id: row.get("dispatch_id")?,
        attempt_id: row.get("attempt_id")?,
        event_id: row.get("event_id")?,
        kind: row.get("kind")?,
        short_id: format!("Q{}", row.get::<_, i64>("rowid")?),
        prompt: row.get("prompt")?,
        choices_json,
        choices,
        allow_text: row.get("allow_text")?,
        status: row.get("status")?,
        answer_text: row.get("answer_text")?,
        answered_by: row.get("answered_by")?,
        version: row.get("version")?,
        delivered_at: row.get("delivered_at")?,
        delivery_attempts: row.get("delivery_attempts")?,
        expires_at: row.get("expires_at")?,
        created_at: row.get("created_at")?,
        answered_at: row.get("answered_at")?,
    })
}

pub(crate) fn get_dispatch(conn: &Connection, id: &str) -> rusqlite::Result<Option<DispatchRecord>> {
    conn.query_row("SELECT * FROM bot_run_dispatches WHERE dispatch_id = ?", [id], dispatch_row).optional()
}

pub(crate) fn get_run(conn: &Connection, id: &str) -> rusqlite::Result<Option<RunRecord>> {
    conn.query_row("SELECT * FROM bot_runs WHERE run_id = ?", [id], run_row).optional()
}

pub(crate) fn is_terminal(status: &str) -> bool {
    matches!(status, "done" | "failed" | "canceled" | "timed_out" | "taken_over")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalDispatchStatus {
    Done,
    Failed,
    Canceled,
    TimedOut,
    TakenOver,
}

impl TerminalDispatchStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Canceled => "canceled",
            Self::TimedOut => "timed_out",
            Self::TakenOver => "taken_over",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct WorkerAttempt {
    pub work_id: String,
    pub attempt_id: String,
    pub chat_id: String,
    pub host_id: String,
    pub terminal_id: Option<String>,
    pub current: bool,
    pub human_kept: bool,
    pub closed_at: Option<u64>,
    pub run_id: String,
    pub repo_path: PathBuf,
    pub worktree_path: PathBuf,
    pub attempt_path: PathBuf,
    pub attempt_identity: Option<String>,
    pub fingerprint: Option<TerminalFingerprint>,
    pub stale_reason: Option<Mismatch>,
    pub last_activity_at: u64,
    pub reap_phase: Option<String>,
    pub reply_identity: Option<String>,
    #[allow(dead_code)]
    pub created_at: u64,
}

pub(crate) const WORKER_ROWS: &str = "SELECT w.*, a.chat_id, a.repo_path, a.worktree_path,
    a.attempt_path, a.attempt_identity, a.fingerprint_json, a.stale_reason, a.last_activity_at,
    a.reap_phase, a.reply_identity FROM bot_work w JOIN bot_worker_attempts a USING(work_id)";

impl WorkerAttempt {
    pub fn in_db(conn: &Connection, work_id: &str) -> rusqlite::Result<Option<Self>> {
        conn.query_row(&format!("{WORKER_ROWS} WHERE w.work_id = ?"), [work_id], Self::from_row).optional()
    }

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            work_id: row.get("work_id")?,
            attempt_id: row.get("attempt_id")?,
            chat_id: row.get("chat_id")?,
            host_id: row.get("host_id")?,
            terminal_id: row.get("terminal_id")?,
            current: row.get("current")?,
            human_kept: row.get("human_kept")?,
            closed_at: row.get("closed_at")?,
            run_id: row.get("run_id")?,
            repo_path: row.get::<_, String>("repo_path")?.into(),
            worktree_path: row.get::<_, String>("worktree_path")?.into(),
            attempt_path: row.get::<_, String>("attempt_path")?.into(),
            attempt_identity: row.get("attempt_identity")?,
            fingerprint: json_column(row, "fingerprint_json", |value| value)?,
            stale_reason: json_column(row, "stale_reason", |value| serde_json::Value::String(value).to_string())?,
            last_activity_at: row.get("last_activity_at")?,
            reap_phase: row.get("reap_phase")?,
            reply_identity: row.get("reply_identity")?,
            created_at: row.get("created_at")?,
        })
    }
}

fn json_column<T: serde::de::DeserializeOwned>(
    row: &Row<'_>, column: &str, json: impl FnOnce(String) -> String,
) -> rusqlite::Result<Option<T>> {
    row.get::<_, Option<String>>(column)?.map(|value| {
        serde_json::from_str(&json(value)).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                row.as_ref().column_index(column).unwrap_or_default(), rusqlite::types::Type::Text,
                Box::new(error),
            )
        })
    }).transpose()
}
