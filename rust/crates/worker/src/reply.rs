use std::path::Path;

use herdr_bot_core::{append_event_in, redact_text};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use rusqlite::{OptionalExtension, params};

use crate::attempt_dir::AttemptDirectory;
use crate::dispatch_record::WorkerAttempt;
use crate::protocol::{
    ATTEMPT_PROTOCOL_VERSION, MAX_SAFE_INTEGER, ScannedEvent, WorkerAnswer, WorkerEvent,
    WorkerEventKind, decode, normalize_choices, read_worker_answer, truncate_utf16, utf16_len,
    write_event,
};
use crate::run_store::RunStore;
use crate::{WorkerError, WorkerResult};

const LEGACY_FILE: &str = "reply.json";
const MAX_LEGACY_BYTES: usize = 1024 * 1024;

pub fn stage_reply_event(path: &Path, event: WorkerEvent, secrets: &[String]) -> WorkerResult<ScannedEvent> {
    write_event(path, None, event, secrets)
}

pub fn read_answer(path: &Path, event_id: &str, secrets: &[String]) -> WorkerResult<Option<WorkerAnswer>> {
    read_worker_answer(path, None, event_id, secrets)
}

pub fn consume_worker_reply(
    store: &RunStore,
    work_id: &str,
    terminal_id: &str,
) -> WorkerResult<Option<serde_json::Value>> {
    let Some(work) = store.read(|conn| Ok(WorkerAttempt::in_db(conn, work_id)?))? else {
        return Ok(None);
    };
    if work.terminal_id.as_deref() != Some(terminal_id) {
        return Ok(None);
    }
    consume_independent_reply(store, &work)?;
    store.read(|conn| {
        let raw: Option<String> = conn
            .query_row(
                "SELECT i.payload_json
                 FROM bot_worker_attempts a
                 JOIN bot_items i ON i.item_id = a.work_id
                 WHERE a.work_id = ?1 AND a.reply_identity IS NOT NULL",
                [work_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw.and_then(|s| serde_json::from_str(&s).ok()))
    })
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct LegacyReply {
    text: String,
    #[serde(default, deserialize_with = "crate::protocol::present", skip_serializing_if = "Option::is_none")]
    choices: Option<Vec<String>>,
    #[serde(default, deserialize_with = "crate::protocol::present", skip_serializing_if = "Option::is_none")]
    quiet: Option<bool>,
    #[serde(default, deserialize_with = "crate::protocol::present", skip_serializing_if = "Option::is_none")]
    diff_summary: Option<String>,
    #[serde(default, deserialize_with = "crate::protocol::present", skip_serializing)]
    created_at: Option<u64>,
}

fn read_legacy(path: &Path, identity: &str, secrets: &[String]) -> WorkerResult<Option<(String, LegacyReply)>> {
    let dir = AttemptDirectory::open(path, Some(identity))?;
    let Some(file) = dir.read(LEGACY_FILE, MAX_LEGACY_BYTES)? else { return Ok(None); };
    let mut reply: LegacyReply = decode(&file.bytes)?;
    if utf16_len(&reply.text) > 128_000
        || reply.diff_summary.as_ref().is_some_and(|value| utf16_len(value) > 32_000)
        || reply.created_at.is_some_and(|value| value > MAX_SAFE_INTEGER)
        || !normalize_choices(reply.choices.as_mut()) {
        return Err(WorkerError::InvalidInput("Invalid legacy Worker reply"));
    }
    reply.text = redact_text(&reply.text, secrets);
    if let Some(summary) = &mut reply.diff_summary { *summary = redact_text(summary, secrets); }
    if let Some(choices) = &mut reply.choices {
        for choice in choices { *choice = redact_text(choice, secrets); }
    }
    Ok(Some((file.identity, reply)))
}

pub(crate) fn legacy_run_event(path: &Path, identity: &str, secrets: &[String]) -> WorkerResult<Option<(String, WorkerEvent)>> {
    let Some((file, reply)) = read_legacy(path, identity, secrets)? else { return Ok(None); };
    let hash = format!("{:x}", Sha256::digest(file.as_bytes()));
    let choices = reply.choices.filter(|choices| !choices.is_empty());
    Ok(Some((file, WorkerEvent {
        protocol_version: ATTEMPT_PROTOCOL_VERSION,
        event_id: format!("legacy_{}", &hash[..16]),
        seq: 1,
        kind: if choices.is_some() { WorkerEventKind::Question } else { WorkerEventKind::Done },
        text: truncate_utf16(&reply.text, 60_000).to_owned(),
        choices,
        allow_text: None,
        diff_summary: reply.diff_summary.map(|value| truncate_utf16(&value, 32_000).to_owned()),
    })))
}

pub(crate) fn consume_legacy(path: &Path, identity: &str, file: &str) -> WorkerResult<bool> {
    AttemptDirectory::open(path, Some(identity))?.consume(LEGACY_FILE, file)
}

pub(crate) fn consume_independent_reply(store: &RunStore, work: &WorkerAttempt) -> WorkerResult<()> {
    let (Some(directory), Some(terminal), Some(fingerprint)) = (&work.attempt_identity, &work.terminal_id, &work.fingerprint) else {
        return Ok(());
    };
    if fingerprint.terminal_id != *terminal { return Ok(()); }
    let Some((file, reply)) = read_legacy(&work.attempt_path, directory, store.secrets())? else { return Ok(()); };
    let changed = store.immediate(|tx| {
        let changed = tx.execute(
            "UPDATE bot_worker_attempts SET reply_identity = ?1, last_activity_at = ?2
             WHERE work_id = ?3 AND reply_identity IS NULL AND attempt_identity = ?4
               AND EXISTS (SELECT 1 FROM bot_work w WHERE w.work_id = ?3 AND w.current = 1
                           AND w.closed_at IS NULL AND w.terminal_id = ?5)
               AND NOT EXISTS (SELECT 1 FROM bot_run_dispatches d WHERE d.work_id = ?3)",
            params![file, store.now(), work.work_id, directory, terminal],
        )?;
        if changed == 0 { return Ok(false); }
        let title = tx.query_row("SELECT title FROM bot_items WHERE item_id = ?", [&work.work_id], |row| row.get::<_, String>(0))
            .optional()?.unwrap_or_else(|| "Worker".into());
        let needs_you = reply.choices.as_ref().is_some_and(|choices| !choices.is_empty());
        let status = if needs_you { "needs_you" } else { "done" };
        let mut payload = serde_json::to_value(&reply)?;
        payload["work_id"] = json!(work.work_id);
        payload["terminal_id"] = json!(terminal);
        payload["status"] = json!(status);
        payload["needs_you"] = json!(needs_you);
        payload["title"] = json!(title);
        payload["summary"] = json!(reply.text);
        payload["human_kept"] = json!(work.human_kept);
        tx.execute(
            "INSERT INTO bot_items (item_id, chat_id, kind, status, title, payload_json, mail_state, created_at, updated_at)
             VALUES (?1, ?2, 'task', ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT(item_id) DO UPDATE SET status = excluded.status, chat_id = excluded.chat_id,
                 payload_json = json_patch(bot_items.payload_json, excluded.payload_json),
                 mail_state = excluded.mail_state, version = bot_items.version + 1, updated_at = excluded.updated_at",
            params![work.work_id, work.chat_id, status, title, payload.to_string(),
                if reply.quiet == Some(true) { "sent" } else { "owed" }, store.now()],
        )?;
        append_event_in(tx, &work.chat_id, None, "worker_card", &payload, store.secrets())?;
        Ok(true)
    })?;
    if changed { store.notify(); }
    consume_legacy(&work.attempt_path, directory, &file)?;
    Ok(())
}
