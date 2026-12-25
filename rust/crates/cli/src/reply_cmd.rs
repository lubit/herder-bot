use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use herdr_bot_core::ensure_private_directory;
use herdr_bot_worker::protocol::{ATTEMPT_PROTOCOL_VERSION, WorkerEvent, WorkerEventKind};
use herdr_bot_worker::reply::{read_answer, stage_reply_event};
use serde_json::json;
use uuid::Uuid;

use crate::flags::{parse_flags, resolve_path, write_json};

fn read_text_option(
    text_file: Option<&str>,
    inline_text: Option<&str>,
) -> Result<Option<String>, String> {
    if let Some(path) = text_file {
        if path == "-" {
            let mut buf = String::new();
            io::stdin()
                .read_to_string(&mut buf)
                .map_err(|e| format!("Failed to read stdin: {e}"))?;
            return Ok(Some(buf));
        }
        let resolved = resolve_path(path);
        let text = fs::read_to_string(&resolved)
            .map_err(|e| format!("Failed to read {}: {e}", resolved.display()))?;
        return Ok(Some(text));
    }
    Ok(inline_text.map(str::to_string))
}

fn stage_legacy_reply(
    attempt_dir: &Path,
    text: &str,
    choices: &[String],
    quiet: bool,
    diff_summary: Option<&str>,
) -> Result<PathBuf, String> {
    ensure_private_directory(attempt_dir).map_err(|e| e.to_string())?;
    let mut payload = serde_json::Map::new();
    payload.insert("text".into(), json!(text));
    if !choices.is_empty() {
        payload.insert("choices".into(), json!(choices));
    }
    if quiet {
        payload.insert("quiet".into(), json!(true));
    }
    if let Some(diff) = diff_summary {
        payload.insert("diff_summary".into(), json!(diff));
    }
    let body = serde_json::to_string_pretty(&serde_json::Value::Object(payload))
        .map_err(|e| format!("Failed to serialize reply: {e}"))?;

    let tmp_path = attempt_dir.join(format!(".reply-{}.tmp", Uuid::new_v4()));
    let final_path = attempt_dir.join("reply.json");
    let res = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to stage reply temp file: {e}"))?;
        file.write_all(body.as_bytes())
            .map_err(|e| format!("Failed to write reply: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to fsync reply: {e}"))?;
        drop(file);
        fs::rename(&tmp_path, &final_path)
            .map_err(|e| format!("Failed to publish reply.json: {e}"))?;
        Ok(())
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    res?;
    Ok(final_path)
}

pub fn run_reply_command(args: &[String]) -> Result<i32, String> {
    let attempt_dir_raw = env::var("HC_BOT_ATTEMPT_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Requires HC_BOT_ATTEMPT_DIR".to_string())?;
    let resolved_dir = resolve_path(&attempt_dir_raw);

    if args.first().map(String::as_str) == Some("read-answer") {
        let event_id = args
            .get(1)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Usage: hc-bot reply read-answer <event_id>".to_string())?;
        let answer = read_answer(&resolved_dir, event_id, &[]).map_err(|e| e.to_string())?;
        write_json(&json!({
            "ok": true,
            "event_id": event_id,
            "found": answer.is_some(),
            "answer": answer,
        }));
        return Ok(0);
    }

    let parsed = parse_flags(args);
    let kind_raw = parsed.first("kind");
    let text = read_text_option(parsed.first("text-file"), parsed.first("text"))?
        .ok_or_else(|| {
            "Requires HC_BOT_ATTEMPT_DIR and --text-file <path|-> (or --text <text> with --kind)"
                .to_string()
        })?;
    ensure_private_directory(&resolved_dir).map_err(|e| e.to_string())?;
    let choices = parsed.all("choice");
    let diff_summary = parsed.first("diff-summary");

    if let Some(kind_str) = kind_raw {
        let kind = match kind_str {
            "done" => WorkerEventKind::Done,
            "question" => WorkerEventKind::Question,
            "escalation" => WorkerEventKind::Escalation,
            other => {
                return Err(format!(
                    "Invalid --kind '{other}' (expected done, question, or escalation)"
                ));
            }
        };
        let event_id = parsed
            .first("event-id")
            .map(str::to_string)
            .unwrap_or_else(|| format!("ev_{}", &Uuid::new_v4().simple().to_string()[..16]));
        let seq: u64 = parsed
            .first("seq")
            .unwrap_or("1")
            .parse()
            .map_err(|_| "Invalid --seq (must be a positive integer)".to_string())?;
        if seq == 0 {
            return Err("Invalid --seq (must be >= 1)".into());
        }
        let allow_text = parsed
            .first("allow-text")
            .map(|v| v != "false" && v != "0");
        let event = WorkerEvent {
            protocol_version: ATTEMPT_PROTOCOL_VERSION,
            event_id,
            seq,
            kind,
            text,
            choices: (!choices.is_empty()).then_some(choices),
            allow_text,
            diff_summary: diff_summary.map(str::to_string),
        };
        let staged = stage_reply_event(&resolved_dir, event, &[]).map_err(|e| e.to_string())?;
        write_json(&json!({
            "ok": true,
            "event_path": staged.file_path,
            "event": staged.event,
        }));
        return Ok(0);
    }

    let quiet = parsed.has("quiet");
    let reply_path = stage_legacy_reply(&resolved_dir, &text, &choices, quiet, diff_summary)?;
    write_json(&json!({
        "ok": true,
        "reply_path": reply_path,
    }));
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stages_v1_event_and_legacy_reply_in_private_attempt_dir() {
        let dir = env::temp_dir().join(format!("herdr-cli-reply-{}", Uuid::new_v4()));
        ensure_private_directory(&dir).unwrap();

        let event = WorkerEvent {
            protocol_version: ATTEMPT_PROTOCOL_VERSION,
            event_id: "ev_12345678".into(),
            seq: 1,
            kind: WorkerEventKind::Done,
            text: "finished".into(),
            choices: None,
            allow_text: None,
            diff_summary: Some("1 file changed".into()),
        };
        let staged = stage_reply_event(&dir, event, &[]).unwrap();
        assert!(staged.file_path.is_file());
        assert_eq!(staged.event.text, "finished");

        let reply_path = stage_legacy_reply(&dir, "legacy done", &[], true, None).unwrap();
        assert!(reply_path.is_file());
        let raw = fs::read_to_string(&reply_path).unwrap();
        assert!(raw.contains("\"legacy done\""));
        assert!(raw.contains("\"quiet\": true"));

        let _ = fs::remove_dir_all(&dir);
    }
}
