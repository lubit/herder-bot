use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::config::{BotConfig, collect_runtime_secrets};
use crate::db::{DbHandle, now_ms};
use crate::memory::{episode_scope_record, parse_episode_scope_from_commits};
use crate::memory_ops::{EpisodeInput, distill_episode, is_valid_repo_slug};
use crate::redact::redact_text;
use crate::repo_id::try_canonical_repo_id;
use crate::{CoreError, CoreResult};

const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
const SAMPLE_LEN: usize = 256;
const DAY_MS: u64 = 86_400_000;
const MAX_EPOCH_MS: u64 = 253_402_300_799_999;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackfillResult {
    pub files: usize,
    pub imported: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone)]
struct TranscriptSource {
    harness: String,
    path: PathBuf,
    host_id: Option<String>,
    space_id: Option<String>,
    terminal_id: Option<String>,
    instance_id: Option<String>,
    native_session_id: Option<String>,
    cwd: Option<String>,
    repo_slug: Option<String>,
    bot_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct TailOptions {
    finalize: bool,
    session_start: bool,
    previous_head: Option<String>,
    test_exit_code: Option<i64>,
}

#[derive(Debug, Clone)]
struct TailResult {
    imported: usize,
    skipped: bool,
}

#[derive(Debug, Clone)]
struct CursorRow {
    inode_gen: String,
    byte_offset: u64,
    file_identity: String,
    sample_hash: String,
    metadata_hash: String,
    user_interrupted: i64,
    last_message_hash: Option<String>,
    last_message_origin: Option<String>,
    cwd: Option<String>,
    space_id: Option<String>,
    repo_slug: Option<String>,
    native_session_id: Option<String>,
    test_exit_code: Option<i64>,
    git_baseline: Option<String>,
    git_evidence_json: Option<String>,
    materialize_pending: i64,
}

struct ParsedRecord {
    byte_offset: u64,
    kind: &'static str,
    text: String,
    created_at: u64,
}

struct NormalizedEvent {
    cwd: Option<String>,
    space_id: Option<String>,
    repo_slug: Option<String>,
    native_session_id: Option<String>,
    test_exit_code: Option<i64>,
    interrupt: bool,
    origin: Option<String>,
    role: Option<&'static str>,
    text: String,
    timestamp: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct GitEvidence {
    head: Option<String>,
    status: Vec<String>,
    commits: Vec<String>,
    #[serde(rename = "verifiedLevel")]
    verified_level: String,
    #[serde(rename = "testExitCode", skip_serializing_if = "Option::is_none")]
    test_exit_code: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RepoDomain {
    owner: String,
    observed: Option<String>,
    bound: Option<String>,
    conflicted: bool,
    shared: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CheckpointEvidence {
    repository: RepoDomain,
    #[serde(rename = "trustedRepoId", skip_serializing_if = "Option::is_none")]
    trusted_repo_id: Option<String>,
    git: Option<GitEvidence>,
    #[serde(rename = "inlineTruncated", skip_serializing_if = "Option::is_none")]
    inline_truncated: Option<bool>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn key_hash(val: &Value) -> String {
    sha256_hex(val.to_string().as_bytes())
}

fn is_valid_harness(h: &str) -> bool {
    matches!(h, "claude" | "codex" | "antigravity" | "shell")
}

fn is_head_sha(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn local_hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname writes a NUL-terminated string up to buf.len().
    if unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) } == 0 {
        let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        if let Ok(s) = std::str::from_utf8(&buf[..len])
            && !s.is_empty()
        {
            return s.to_string();
        }
    }
    "localhost".to_string()
}

fn is_nonempty_clean(s: &str) -> bool {
    !s.is_empty() && s.len() <= 4096 && !s.contains('\0')
}

fn message_text(val: Option<&Value>) -> String {
    let Some(val) = val else {
        return String::new();
    };
    match val {
        Value::String(s) => s.clone(),
        Value::Array(arr) => {
            let mut parts = Vec::new();
            for item in arr {
                match item {
                    Value::String(s) => parts.push(s.clone()),
                    Value::Object(map) => {
                        let ty = map.get("type").and_then(Value::as_str).unwrap_or("");
                        let type_ok = ty.is_empty()
                            || matches!(ty, "text" | "input_text" | "output_text");
                        if type_ok
                            && let Some(t) = map.get("text").and_then(Value::as_str)
                            && !t.is_empty()
                        {
                            parts.push(t.to_string());
                        }
                    }
                    _ => {}
                }
            }
            parts.join("\n")
        }
        Value::Object(map) => message_text(
            map.get("parts")
                .or_else(|| map.get("content"))
                .or_else(|| map.get("text")),
        ),
        _ => String::new(),
    }
}

fn parse_timestamp_ms(val: Option<&Value>) -> Option<u64> {
    let val = val?;
    let ms = match val {
        Value::Number(n) => n.as_u64()?,
        Value::String(s) => parse_iso_prefix_to_ms(s)?,
        _ => return None,
    };
    (ms <= MAX_EPOCH_MS).then_some(ms)
}

fn parse_iso_prefix_to_ms(s: &str) -> Option<u64> {
    let s = s.trim();
    if let Ok(n) = s.parse::<u64>() {
        return Some(n);
    }
    // Minimal RFC3339/ISO-8601 UTC parser (YYYY-MM-DDTHH:MM:SS[.sss]Z).
    let bytes = s.as_bytes();
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b' ') {
        return None;
    }
    let y: i64 = s.get(0..4)?.parse().ok()?;
    let m: u32 = s.get(5..7)?.parse().ok()?;
    let d: u32 = s.get(8..10)?.parse().ok()?;
    let hour: u64 = s.get(11..13)?.parse().ok()?;
    let min: u64 = s.get(14..16)?.parse().ok()?;
    let sec: u64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    // Howard Hinnant's days_from_civil.
    let y_adj = y - i64::from(m <= 2);
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = (y_adj - era * 400) as u64;
    let m_u = m as u64;
    let d_u = d as u64;
    let doy = (153 * (if m_u > 2 { m_u - 3 } else { m_u + 9 }) + 2) / 5 + d_u - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    if days < 0 {
        return None;
    }
    let mut millis = 0u64;
    if let Some(rest) = s.get(19..)
        && let Some(after_dot) = rest.strip_prefix('.')
    {
        let digits: String = after_dot.chars().take_while(|c| c.is_ascii_digit()).take(3).collect();
        if !digits.is_empty() {
            let padded = format!("{digits:0<3}");
            millis = padded.parse::<u64>().unwrap_or(0);
        }
    }
    Some((days as u64) * 86_400_000 + (hour * 3600 + min * 60 + sec) * 1000 + millis)
}

fn opt_clean_str(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(s) = obj.get(*k).and_then(Value::as_str)
            && is_nonempty_clean(s)
        {
            return Some(s.to_string());
        }
    }
    None
}

fn normalize_line(data: &Value, agent: &str) -> Option<NormalizedEvent> {
    let data_obj = data.as_object()?;
    let payload_val = if agent == "codex"
        && let Some(p) = data_obj.get("payload")
        && p.is_object()
    {
        p
    } else {
        data
    };
    let payload = payload_val.as_object()?;
    let ty = opt_clean_str(payload, &["type", "kind"]).unwrap_or_default();
    let msg_obj = payload
        .get("message")
        .and_then(Value::as_object)
        .unwrap_or(payload);
    let role_raw = msg_obj
        .get("role")
        .and_then(Value::as_str)
        .or_else(|| payload.get("role").and_then(Value::as_str))
        .or_else(|| payload.get("author").and_then(Value::as_str))
        .unwrap_or(&ty);
    let content = message_text(
        msg_obj
            .get("content")
            .or_else(|| msg_obj.get("parts"))
            .or_else(|| msg_obj.get("text"))
            .or_else(|| payload.get("message")),
    );
    let ty_lower = ty.to_ascii_lowercase();
    let interrupt = payload.get("interrupted").and_then(Value::as_bool) == Some(true)
        || matches!(
            ty_lower.as_str(),
            "interrupt" | "interrupted" | "user_interrupt" | "turn_aborted" | "turn_interrupted"
        )
        || content.trim_start().starts_with("[Request interrupted by user")
        || content.trim_start().starts_with("<turn_aborted>");
    let origin = (agent == "codex")
        .then(|| data_obj.get("type").and_then(Value::as_str).map(ToOwned::to_owned))
        .flatten();
    let speaker = if interrupt {
        None
    } else {
        match role_raw.to_ascii_lowercase().as_str() {
            "user" | "human" | "user_message" => Some("user"),
            "assistant" | "model" | "agent" | "agent_message" | "assistant_message" => {
                Some("assistant")
            }
            _ => None,
        }
    };
    let cwd = opt_clean_str(payload, &["cwd"]).or_else(|| opt_clean_str(data_obj, &["cwd"]));
    let space_id = opt_clean_str(payload, &["space_id", "spaceId"])
        .or_else(|| opt_clean_str(data_obj, &["space_id", "spaceId"]));
    let repo_slug =
        opt_clean_str(payload, &["repo_slug"]).or_else(|| opt_clean_str(data_obj, &["repo_slug"]));
    let data_type = data_obj.get("type").and_then(Value::as_str);
    let native_session_id = opt_clean_str(payload, &["native_session_id", "sessionId", "session_id"])
        .or_else(|| {
            if data_type == Some("session_meta") {
                opt_clean_str(payload, &["id"])
            } else {
                None
            }
        });
    let test_exit_code = payload
        .get("test_exit_code")
        .and_then(Value::as_i64)
        .or_else(|| {
            if ty == "test_result" {
                payload.get("exit_code").and_then(Value::as_i64)
            } else {
                None
            }
        });
    let timestamp = parse_timestamp_ms(payload.get("timestamp").or_else(|| data_obj.get("timestamp")));
    Some(NormalizedEvent {
        cwd,
        space_id,
        repo_slug,
        native_session_id,
        test_exit_code,
        interrupt,
        origin,
        role: speaker,
        text: content,
        timestamp,
    })
}

fn is_correction_text(text: &str) -> bool {
    if ["不要", "别改", "别再", "不对", "错了", "应该用", "应当用"]
        .iter()
        .any(|p| text.contains(p))
    {
        return true;
    }
    if let Some(pos) = text.find('按') {
        let rest: String = text[pos..].chars().take(42).collect();
        if rest.contains("规范") || rest.contains("约定") {
            return true;
        }
    }
    let lower = text.to_lowercase();
    if lower.contains("actually,")
        || lower.contains("actually ")
        || lower.contains("do not")
        || lower.contains("don't")
        || lower.contains("don’t")
        || lower.contains("instead")
        || lower.contains("you should use")
        || lower.contains("no,")
        || lower.contains("no!")
    {
        return true;
    }
    false
}

fn is_space_memory_off(
    config: &BotConfig,
    space_id: Option<&str>,
    cwd: Option<&str>,
    repo_slug: Option<&str>,
) -> bool {
    let resolved_cwd = cwd.map(Path::new).map(|p| std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf()));
    for (id, policy) in &config.bot.spaces {
        if policy.memory != "off" {
            continue;
        }
        if space_id == Some(id.as_str()) {
            return true;
        }
        if let Some(ref repo) = policy.repo
            && repo_slug == Some(repo.as_str())
        {
            return true;
        }
        if let Some(ref dir) = policy.cwd
            && let Some(ref current) = resolved_cwd
        {
            let policy_dir = std::path::absolute(dir).unwrap_or_else(|_| PathBuf::from(dir));
            if current == &policy_dir || current.starts_with(&policy_dir) {
                return true;
            }
        }
    }
    false
}

fn sample_file(file: &mut File, offset: u64) -> CoreResult<String> {
    let len = (offset as usize).min(SAMPLE_LEN);
    let mut first = vec![0u8; len];
    let mut last = vec![0u8; len];
    if len > 0 {
        file.seek(SeekFrom::Start(0))
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        file.read_exact(&mut first)
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        if offset as usize > len {
            file.seek(SeekFrom::Start(offset - len as u64))
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            file.read_exact(&mut last)
                .map_err(|e| CoreError::Internal(e.to_string()))?;
        } else {
            last.copy_from_slice(&first);
        }
    }
    let mut combined = Vec::with_capacity(first.len() + last.len());
    combined.extend_from_slice(&first);
    combined.extend_from_slice(&last);
    Ok(sha256_hex(&combined))
}

fn read_git_evidence(
    cwd: &Path,
    previous_head: Option<&str>,
    test_exit_code: Option<i64>,
    secrets: &[String],
) -> GitEvidence {
    let run_git = |args: &[&str]| -> String {
        let mut cmd = Command::new("git");
        for (k, _) in std::env::vars_os() {
            if k.to_string_lossy().starts_with("GIT_") {
                cmd.env_remove(k);
            }
        }
        cmd.args(["--no-optional-locks", "-C"])
            .arg(cwd)
            .args(["-c", "core.fsmonitor=false"])
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0");
        match cmd.output() {
            Ok(out) if out.status.success() => {
                String::from_utf8_lossy(&out.stdout).trim_end().to_string()
            }
            _ => String::new(),
        }
    };
    let rev = run_git(&["rev-parse", "--verify", "HEAD"]);
    let head = is_head_sha(&rev).then_some(rev);
    let status_raw = run_git(&["status", "--short", "--ignore-submodules"]);
    let status: Vec<String> = status_raw
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| redact_text(l, secrets))
        .collect();
    let commits: Vec<String> = if let (Some(h), Some(prev)) = (&head, previous_head)
        && is_head_sha(prev)
        && prev != h
    {
        let range = format!("{prev}..{h}");
        run_git(&["log", "--max-count=25", "--format=%H %s", &range, "--"])
            .lines()
            .filter(|l| !l.is_empty())
            .map(|l| redact_text(l, secrets))
            .collect()
    } else {
        Vec::new()
    };
    let verified_level = if test_exit_code.is_some_and(|c| c != 0) {
        "pitfall"
    } else if test_exit_code == Some(0) || !commits.is_empty() {
        "verified"
    } else {
        "unverified"
    };
    GitEvidence {
        head,
        status,
        commits,
        verified_level: verified_level.to_string(),
        test_exit_code,
    }
}

fn load_cursor(db: &DbHandle, source_id: &str) -> CoreResult<Option<CursorRow>> {
    db.with_conn(|conn| {
        conn.query_row(
            "SELECT s.inode_gen, s.byte_offset, s.space_id, s.repo_slug, s.native_session_id,
                    c.file_identity, c.sample_hash, c.metadata_hash, c.user_interrupted,
                    c.last_message_hash, c.last_message_origin, c.cwd, c.git_baseline,
                    c.git_evidence_json, c.test_exit_code, c.materialize_pending
             FROM ingest_sources s JOIN ingest_checkpoints c USING(source_id)
             WHERE s.source_id = ?1",
            params![source_id],
            |r| {
                Ok(CursorRow {
                    inode_gen: r.get(0)?,
                    byte_offset: r.get::<_, i64>(1)?.max(0) as u64,
                    space_id: r.get(2)?,
                    repo_slug: r.get(3)?,
                    native_session_id: r.get(4)?,
                    file_identity: r.get(5)?,
                    sample_hash: r.get(6)?,
                    metadata_hash: r.get(7)?,
                    user_interrupted: r.get(8)?,
                    last_message_hash: r.get(9)?,
                    last_message_origin: r.get(10)?,
                    cwd: r.get(11)?,
                    git_baseline: r.get(12)?,
                    git_evidence_json: r.get(13)?,
                    test_exit_code: r.get(14)?,
                    materialize_pending: r.get(15)?,
                })
            },
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("Load ingest cursor: {e}")))
    })
}

fn sanitize_slug_for_episode(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '_' | '.' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_start_matches('.');
    let limited: String = trimmed.chars().take(128).collect();
    is_valid_repo_slug(&limited).then_some(limited)
}

fn tail_transcript(
    db: &DbHandle,
    config: &BotConfig,
    secrets: &[String],
    source: TranscriptSource,
    opts: TailOptions,
) -> CoreResult<TailResult> {
    if !is_valid_harness(&source.harness) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid harness: {}",
            source.harness
        )));
    }
    let host = source.host_id.clone().unwrap_or_else(local_hostname);
    let identify = |p: &Path| key_hash(&json!([host, source.harness, p.display().to_string()]));
    let abs_input = std::path::absolute(&source.path).unwrap_or_else(|_| source.path.clone());
    if is_space_memory_off(
        config,
        source.space_id.as_deref(),
        source.cwd.as_deref(),
        source.repo_slug.as_deref(),
    ) {
        return Ok(TailResult {
            imported: 0,
            skipped: true,
        });
    }
    let Ok(real_path) = fs::canonicalize(&abs_input) else {
        return Ok(TailResult {
            imported: 0,
            skipped: true,
        });
    };
    let source_id = identify(&real_path);
    let mut file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(&real_path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TailResult {
                imported: 0,
                skipped: true,
            });
        }
        Err(e) => return Err(CoreError::Internal(format!("Open transcript: {e}"))),
    };
    let info = file
        .metadata()
        .map_err(|e| CoreError::Internal(format!("Stat transcript: {e}")))?;
    if !info.is_file() {
        return Ok(TailResult {
            imported: 0,
            skipped: true,
        });
    }

    let previous = load_cursor(db, &source_id)?;
    if let Some(ref prev) = previous
        && is_space_memory_off(
            config,
            prev.space_id.as_deref(),
            prev.cwd.as_deref(),
            prev.repo_slug.as_deref(),
        )
    {
        return Ok(TailResult {
            imported: 0,
            skipped: true,
        });
    }

    let birthtime_ms = info
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let identity = format!("{}:{}:{}", info.dev(), info.ino(), birthtime_ms);
    let same = if let Some(ref prev) = previous
        && prev.file_identity == identity
        && info.len() >= prev.byte_offset
    {
        sample_file(&mut file, prev.byte_offset)? == prev.sample_hash
    } else {
        false
    };
    let saved = same.then_some(previous.as_ref()).flatten();
    let inode_gen = saved
        .map(|s| s.inode_gen.clone())
        .unwrap_or_else(|| {
            key_hash(&json!([
                identity,
                previous.as_ref().map(|p| p.inode_gen.as_str()).unwrap_or("initial")
            ]))
        });
    let episode_id = format!("ep-{}", &key_hash(&json!([source_id, inode_gen]))[..32]);

    let worker_meta: Option<(String, Option<String>)> =
        if let (Some(tid), Some(iid)) = (&source.terminal_id, &source.instance_id) {
            db.with_conn(|conn| {
                conn.query_row(
                    "SELECT c.bot_id, a.repo_path
                     FROM bot_work w
                     JOIN bot_worker_attempts a USING(work_id)
                     JOIN chats c ON c.chat_id = a.chat_id
                     WHERE w.terminal_id = ?1 AND w.instance_id = ?2
                     ORDER BY w.created_at DESC LIMIT 1",
                    params![tid, iid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| CoreError::Internal(e.to_string()))
            })?
        } else {
            None
        };

    let checkpoint: Option<CheckpointEvidence> = saved
        .and_then(|s| s.git_evidence_json.as_deref())
        .and_then(|raw| serde_json::from_str(raw).ok());
    let prior_scope = db.with_conn(|conn| {
        let commits: Option<String> = conn
            .query_row(
                "SELECT git_commits_json FROM episodes WHERE episode_id = ?1",
                params![episode_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .flatten();
        Ok(parse_episode_scope_from_commits(commits.as_deref()))
    })?;
    let prior_owner = checkpoint
        .as_ref()
        .map(|c| c.repository.owner.as_str())
        .or_else(|| prior_scope.as_ref().map(|s| s.0.as_str()));
    let requested_owner = source
        .bot_id
        .as_deref()
        .or_else(|| worker_meta.as_ref().map(|w| w.0.as_str()));
    if let (Some(po), Some(ro)) = (prior_owner, requested_owner)
        && po != ro
    {
        return Ok(TailResult {
            imported: 0,
            skipped: true,
        });
    }
    let owner = prior_owner
        .or(requested_owner)
        .unwrap_or(&config.bot_id)
        .to_string();
    let worker_repo = worker_meta
        .as_ref()
        .filter(|(b, _)| b == &owner)
        .and_then(|(_, rp)| rp.as_deref())
        .and_then(|rp| try_canonical_repo_id(Path::new(rp)));
    let trusted_repo_id = checkpoint
        .as_ref()
        .and_then(|c| c.trusted_repo_id.clone())
        .or(worker_repo.clone());
    let bound = trusted_repo_id.clone();
    let mut observed = checkpoint.as_ref().and_then(|c| c.repository.observed.clone());
    let mut conflicted = checkpoint
        .as_ref()
        .is_some_and(|c| c.repository.conflicted)
        || (worker_repo.is_some()
            && trusted_repo_id.is_some()
            && worker_repo != trusted_repo_id);
    let mut observe_cwd = |dir: Option<&str>| {
        let Some(dir) = dir else { return };
        if conflicted {
            return;
        }
        match try_canonical_repo_id(Path::new(dir)) {
            None => conflicted = true,
            Some(id) => {
                if observed.as_deref().is_some_and(|o| o != id)
                    || bound.as_deref().is_some_and(|b| b != id)
                {
                    conflicted = true;
                }
                if observed.is_none() {
                    observed = Some(id);
                }
            }
        }
    };
    observe_cwd(source.cwd.as_deref());

    let resume = checkpoint.is_some().then_some(saved).flatten();
    let mut byte_offset = resume.map(|r| r.byte_offset).unwrap_or(0);
    let mut inline_truncated = checkpoint
        .as_ref()
        .and_then(|c| c.inline_truncated)
        .unwrap_or_else(|| saved.is_some_and(|s| s.byte_offset > 0 || s.git_evidence_json.is_some()));

    file.seek(SeekFrom::Start(byte_offset))
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    let mut raw_buf = Vec::new();
    let to_read = info.len().saturating_sub(byte_offset) as usize;
    if to_read > 0 {
        let mut limited = (&mut file).take(to_read as u64);
        limited
            .read_to_end(&mut raw_buf)
            .map_err(|e| CoreError::Internal(format!("Read transcript: {e}")))?;
    }

    let mtime_ms = info
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or_else(now_ms);
    let clean = |s: &str| redact_text(s, secrets);
    let mut records = Vec::new();
    let mut meta_cwd = source.cwd.clone().or_else(|| saved.and_then(|s| s.cwd.clone()));
    let mut meta_repo = source
        .repo_slug
        .clone()
        .or_else(|| saved.and_then(|s| s.repo_slug.clone()));
    let mut meta_space = source
        .space_id
        .clone()
        .or_else(|| saved.and_then(|s| s.space_id.clone()));
    let mut meta_session = source
        .native_session_id
        .clone()
        .or_else(|| saved.and_then(|s| s.native_session_id.clone()));
    let mut meta_interrupted = resume.is_some_and(|r| r.user_interrupted != 0);
    let mut meta_last_hash = resume.and_then(|r| r.last_message_hash.clone());
    let mut meta_last_origin = resume.and_then(|r| r.last_message_origin.clone());
    let mut meta_test_exit = saved.and_then(|s| s.test_exit_code);

    let mut pos = 0usize;
    let base_offset = byte_offset;
    while pos < raw_buf.len() {
        let rel_nl = raw_buf[pos..].iter().position(|&b| b == b'\n');
        let (line_bytes, next_pos) = match rel_nl {
            Some(i) => (&raw_buf[pos..pos + i], pos + i + 1),
            None if opts.finalize => (&raw_buf[pos..], raw_buf.len()),
            None => break,
        };
        let start_off = base_offset + pos as u64;
        pos = next_pos;
        byte_offset = base_offset + next_pos as u64;
        if line_bytes.len() > MAX_LINE_BYTES {
            inline_truncated = true;
            continue;
        }
        let Ok(line_str) = std::str::from_utf8(line_bytes) else {
            continue;
        };
        let Ok(data) = serde_json::from_str::<Value>(line_str) else {
            continue;
        };
        let Some(event) = normalize_line(&data, &source.harness) else {
            continue;
        };
        observe_cwd(data.get("cwd").and_then(Value::as_str));
        observe_cwd(event.cwd.as_deref());
        let next_cwd = event.cwd.clone().or_else(|| meta_cwd.clone());
        if source.repo_slug.is_none() {
            if let Some(rs) = event.repo_slug.clone() {
                meta_repo = Some(rs);
            } else if event.cwd.is_some() && event.cwd != meta_cwd {
                meta_repo = None;
            }
        }
        meta_cwd = next_cwd;
        if source.space_id.is_none()
            && let Some(sp) = event.space_id
        {
            meta_space = Some(sp);
        }
        if source.native_session_id.is_none()
            && let Some(ns) = event.native_session_id
        {
            meta_session = Some(ns);
        }
        if let Some(code) = event.test_exit_code {
            meta_test_exit = Some(code);
        }
        meta_interrupted = meta_interrupted || event.interrupt;
        let inferred_repo = meta_repo.clone().or_else(|| {
            meta_cwd
                .as_deref()
                .and_then(|c| Path::new(c).file_name())
                .map(|n| n.to_string_lossy().to_string())
        });
        if is_space_memory_off(
            config,
            meta_space.as_deref(),
            meta_cwd.as_deref(),
            inferred_repo.as_deref(),
        ) {
            return Ok(TailResult {
                imported: 0,
                skipped: true,
            });
        }

        let text = if event.role.is_some() && !event.text.trim().is_empty() {
            Some(clean(&event.text))
        } else {
            None
        };
        let Some(text) = text else { continue };
        let role = event.role.unwrap();
        let hash = key_hash(&json!([role, text]));
        let mirrored = event.origin.is_some()
            && meta_last_origin.is_some()
            && meta_last_origin != event.origin
            && meta_last_hash.as_deref() == Some(hash.as_str());
        meta_last_hash = Some(hash);
        meta_last_origin = if mirrored { None } else { event.origin };
        if mirrored {
            continue;
        }
        let kind = if role == "user" {
            let is_corr = meta_interrupted || is_correction_text(&text);
            meta_interrupted = false;
            if is_corr {
                "user_correction"
            } else {
                "user_message"
            }
        } else {
            "assistant_message"
        };
        records.push(ParsedRecord {
            byte_offset: start_off,
            kind,
            text,
            created_at: event.timestamp.unwrap_or(mtime_ms),
        });
    }

    let raw_repo = meta_repo.clone().or_else(|| {
        meta_cwd
            .as_deref()
            .and_then(|c| Path::new(c).file_name())
            .map(|n| n.to_string_lossy().to_string())
    });
    let repo_slug = raw_repo.as_deref().and_then(sanitize_slug_for_episode);
    if is_space_memory_off(
        config,
        meta_space.as_deref(),
        meta_cwd.as_deref(),
        repo_slug.as_deref(),
    ) {
        return Ok(TailResult {
            imported: 0,
            skipped: true,
        });
    }

    let test_exit_code = opts.test_exit_code.or(meta_test_exit);
    let shared = if !conflicted
        && let Some(ref tid) = trusted_repo_id
        && observed.as_deref() == Some(tid.as_str())
        && prior_scope
            .as_ref()
            .is_none_or(|(_, sc, can)| sc == "repo_shared" && can.as_deref() == Some(tid.as_str()))
    {
        Some(tid.clone())
    } else {
        None
    };

    let old_git = checkpoint.as_ref().and_then(|c| c.git.clone());
    let new_git = if opts.finalize
        && !conflicted
        && let Some(ref cwd_s) = meta_cwd
        && Path::new(cwd_s).is_absolute()
    {
        let prev_head = opts
            .previous_head
            .as_deref()
            .or_else(|| saved.and_then(|s| s.git_baseline.as_deref()));
        Some(read_git_evidence(Path::new(cwd_s), prev_head, test_exit_code, secrets))
    } else {
        None
    };
    let retained_git = match (&new_git, &old_git) {
        (Some(ev), Some(old))
            if ev.verified_level == "unverified"
                && old.verified_level != "unverified"
                && old.head == ev.head =>
        {
            Some(old.clone())
        }
        (Some(ev), _) => Some(ev.clone()),
        (None, Some(old)) => Some(old.clone()),
        (None, None) => None,
    };
    let baseline = if opts.session_start
        && !conflicted
        && let Some(ref cwd_s) = meta_cwd
        && Path::new(cwd_s).is_absolute()
    {
        read_git_evidence(Path::new(cwd_s), None, None, secrets).head
    } else {
        new_git
            .as_ref()
            .and_then(|g| g.head.clone())
            .or_else(|| saved.and_then(|s| s.git_baseline.clone()))
    };

    let sample_hash = sample_file(&mut file, byte_offset)?;
    let persisted = CheckpointEvidence {
        repository: RepoDomain {
            owner: owner.clone(),
            observed,
            bound,
            conflicted,
            shared: shared.clone(),
        },
        trusted_repo_id,
        git: if conflicted { None } else { retained_git },
        inline_truncated: Some(inline_truncated),
    };
    let metadata_hash = key_hash(&json!([
        meta_space,
        repo_slug,
        meta_session,
        test_exit_code,
        persisted
    ]));
    let evidence_json =
        serde_json::to_string(&persisted).map_err(|e| CoreError::Internal(e.to_string()))?;
    let finalize =
        opts.finalize || (prior_scope.as_ref().is_some_and(|(_, sc, _)| sc == "repo_shared") && shared.is_none());

    let stored = db.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let now_i64 = now_ms() as i64;
        let path_str = real_path.display().to_string();
        tx.execute(
            "INSERT INTO ingest_sources(
                source_id, host_id, harness, space_id, repo_slug, terminal_id, instance_id,
                native_session_id, file_path, inode_gen, byte_offset, updated_at
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
             ON CONFLICT(source_id) DO UPDATE SET
                space_id = coalesce(excluded.space_id, ingest_sources.space_id),
                repo_slug = excluded.repo_slug,
                terminal_id = coalesce(excluded.terminal_id, ingest_sources.terminal_id),
                instance_id = coalesce(excluded.instance_id, ingest_sources.instance_id),
                native_session_id = excluded.native_session_id,
                file_path = excluded.file_path,
                inode_gen = excluded.inode_gen,
                byte_offset = excluded.byte_offset,
                updated_at = excluded.updated_at",
            params![
                source_id,
                clean(&host),
                source.harness,
                meta_space.as_deref().map(clean),
                repo_slug.as_deref().map(clean),
                source.terminal_id.as_deref().map(clean),
                source.instance_id.as_deref().map(clean),
                meta_session.as_deref().map(clean),
                clean(&path_str),
                inode_gen,
                byte_offset as i64,
                now_i64
            ],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;

        let forgotten: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM forgotten_episodes WHERE episode_id = ?1",
                params![episode_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let mut imported = 0usize;
        if forgotten.is_none() {
            for rec in &records {
                let changed = tx
                    .execute(
                        "INSERT OR IGNORE INTO ingest_records(
                            source_id, inode_gen, byte_offset, episode_id, kind, text, created_at
                         ) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                        params![
                            source_id,
                            inode_gen,
                            rec.byte_offset as i64,
                            episode_id,
                            rec.kind,
                            rec.text,
                            rec.created_at as i64
                        ],
                    )
                    .map_err(|e| CoreError::Internal(e.to_string()))?;
                imported += changed;
            }
        }
        let same_prev = previous
            .as_ref()
            .filter(|p| p.inode_gen == inode_gen);
        let dirty = forgotten.is_none()
            && (imported > 0
                || same_prev.is_none_or(|p| p.metadata_hash != metadata_hash || p.materialize_pending != 0));
        let pending = if dirty {
            if finalize || same_prev.is_some_and(|p| p.materialize_pending == 2) {
                2
            } else {
                1
            }
        } else {
            0
        };
        tx.execute(
            "INSERT OR REPLACE INTO ingest_checkpoints(
                source_id, file_identity, sample_hash, metadata_hash, user_interrupted,
                last_message_hash, last_message_origin, cwd, git_baseline, git_evidence_json,
                test_exit_code, materialize_pending
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![
                source_id,
                identity,
                sample_hash,
                metadata_hash,
                i64::from(meta_interrupted),
                meta_last_hash,
                meta_last_origin,
                meta_cwd.as_deref().map(clean),
                baseline,
                evidence_json,
                test_exit_code,
                pending
            ],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.commit().map_err(|e| CoreError::Internal(e.to_string()))?;
        Ok((imported, pending))
    })?;

    if stored.1 == 2 {
        materialize_episode(
            db,
            &config.memory_dir,
            secrets,
            &source_id,
            &episode_id,
            &inode_gen,
            byte_offset,
            &metadata_hash,
        )?;
    }
    Ok(TailResult {
        imported: stored.0,
        skipped: false,
    })
}

#[allow(clippy::too_many_arguments)]
fn materialize_episode(
    db: &DbHandle,
    memory_dir: &Path,
    secrets: &[String],
    source_id: &str,
    episode_id: &str,
    inode_gen: &str,
    byte_offset: u64,
    metadata_hash: &str,
) -> CoreResult<()> {
    let snapshot = db.with_conn(|conn| {
        #[allow(clippy::type_complexity)]
        let src: Option<(String, String, Option<String>, Option<String>, String, Option<i64>)> = conn
            .query_row(
                "SELECT s.host_id, s.harness, s.space_id, s.repo_slug,
                        c.git_evidence_json, c.test_exit_code
                 FROM ingest_sources s JOIN ingest_checkpoints c USING(source_id)
                 WHERE s.source_id = ?1 AND s.inode_gen = ?2 AND s.byte_offset = ?3
                   AND c.metadata_hash = ?4 AND c.materialize_pending = 2",
                params![source_id, inode_gen, byte_offset as i64, metadata_hash],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .optional()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let Some(src) = src else {
            return Ok(None);
        };
        let mut stmt = conn
            .prepare(
                "SELECT kind, text, created_at FROM ingest_records
                 WHERE episode_id = ?1 ORDER BY byte_offset LIMIT 400",
            )
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let records: Vec<(String, String, u64)> = stmt
            .query_map(params![episode_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, i64>(2)?.max(0) as u64,
                ))
            })
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        Ok(Some((src, records)))
    })?;

    let Some(((host_id, harness, space_id, repo_slug, ev_json, test_exit_code), records)) = snapshot
    else {
        return Ok(());
    };
    if let Some(first) = records.first() {
        let cp: CheckpointEvidence = serde_json::from_str(&ev_json)
            .map_err(|e| CoreError::Internal(format!("Invalid checkpoint evidence: {e}")))?;
        let verified_level = if cp.repository.conflicted {
            "unverified".to_string()
        } else if let Some(ref g) = cp.git {
            g.verified_level.clone()
        } else {
            match test_exit_code {
                None => "unverified".to_string(),
                Some(0) => "verified".to_string(),
                Some(_) => "pitfall".to_string(),
            }
        };
        let goal: String = records
            .iter()
            .find(|(k, t, _)| k != "assistant_message" && !t.is_empty())
            .unwrap_or(first)
            .1
            .chars()
            .take(1500)
            .collect();
        let summary_md: String = records
            .iter()
            .map(|(k, t, _)| {
                let clipped: String = t.chars().take(1500).collect();
                format!("- **{k}** {clipped}")
            })
            .collect::<Vec<_>>()
            .join("\n")
            .chars()
            .take(31_998)
            .collect();
        let mut facts = Vec::new();
        if let Some(ref g) = cp.git {
            if let Some(ref h) = g.head {
                facts.push(format!("HEAD {h}"));
            }
            facts.extend(g.status.iter().cloned());
        }
        if let Some(code) = test_exit_code {
            facts.push(format!("Test exit code {code}"));
        }
        let pitfalls_md = (verified_level == "pitfall" && !facts.is_empty()).then(|| facts.join("\n"));
        let title_line: String = goal
            .trim()
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(120)
            .collect();
        let title = if title_line.is_empty() {
            format!("{harness} session")
        } else {
            title_line
        };
        let repo = (!cp.repository.conflicted)
            .then_some(repo_slug)
            .flatten()
            .filter(|s| !s.contains("[REDACTED]") && is_valid_repo_slug(s));
        let canonical = cp.repository.shared.clone();
        let mut git_commits = vec![episode_scope_record(
            &cp.repository.owner,
            if canonical.is_some() {
                "repo_shared"
            } else {
                "bot_private"
            },
            canonical.as_deref(),
            "transcript",
        )];
        if let Some(ref g) = cp.git {
            git_commits.extend(g.commits.iter().cloned());
        }
        git_commits.extend(facts);
        let user_corrections: Vec<String> = records
            .iter()
            .filter(|(k, t, _)| k == "user_correction" && !t.is_empty())
            .map(|(_, t, _)| t.chars().take(1500).collect())
            .collect();
        let _ = distill_episode(
            db,
            memory_dir,
            secrets,
            EpisodeInput {
                episode_id: episode_id.to_string(),
                host_id,
                space_id,
                repo_slug: repo,
                harness,
                title,
                goal,
                summary_md,
                pitfalls_md,
                verified_level,
                user_corrections,
                git_commits,
                created_at: first.2,
            },
        )?;
    }

    db.with_conn(|conn| {
        conn.execute(
            "UPDATE ingest_checkpoints SET materialize_pending = 0
             WHERE source_id = ?1 AND metadata_hash = ?2
               AND EXISTS (
                 SELECT 1 FROM ingest_sources
                 WHERE source_id = ?1 AND inode_gen = ?3 AND byte_offset = ?4
               )",
            params![source_id, metadata_hash, inode_gen, byte_offset as i64],
        )
        .map_err(|e| CoreError::Internal(e.to_string()))?;
        Ok(())
    })
}

fn collect_recent_files(root: &Path, since_ms: u64, out: &mut Vec<PathBuf>) {
    let Ok(meta) = fs::metadata(root) else {
        return;
    };
    if meta.is_file() {
        let is_jsonl = root
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("jsonl") || e.eq_ignore_ascii_case("ndjson"));
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        if is_jsonl && mtime_ms >= since_ms {
            out.push(root.to_path_buf());
        }
        return;
    }
    if !meta.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.filter_map(Result::ok).map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        collect_recent_files(&p, since_ms, out);
    }
}

pub fn backfill_transcripts(
    db: &DbHandle,
    config: &BotConfig,
    days: u32,
    home_dir: &Path,
) -> CoreResult<BackfillResult> {
    let env: BTreeMap<String, String> = std::env::vars().collect();
    let secrets = collect_runtime_secrets(config, &env);
    let since_ms = now_ms().saturating_sub(u64::from(days.min(36_500)) * DAY_MS);
    let roots = [
        ("claude", home_dir.join(".claude").join("projects")),
        ("codex", home_dir.join(".codex").join("sessions")),
        ("codex", home_dir.join(".codex").join("archived_sessions")),
        (
            "antigravity",
            home_dir
                .join(".gemini")
                .join("antigravity")
                .join("transcripts"),
        ),
        ("antigravity", home_dir.join(".antigravity").join("transcripts")),
    ];
    let mut result = BackfillResult::default();
    for (harness, root) in roots {
        let mut files = Vec::new();
        collect_recent_files(&root, since_ms, &mut files);
        for path in files {
            let tail = tail_transcript(
                db,
                config,
                &secrets,
                TranscriptSource {
                    harness: harness.to_string(),
                    path,
                    host_id: None,
                    space_id: None,
                    terminal_id: None,
                    instance_id: None,
                    native_session_id: None,
                    cwd: None,
                    repo_slug: None,
                    bot_id: None,
                },
                TailOptions {
                    finalize: true,
                    ..Default::default()
                },
            )?;
            result.files += 1;
            result.imported += tail.imported;
            result.skipped += usize::from(tail.skipped);
        }
    }
    Ok(result)
}

pub fn handle_hook_event(db: &DbHandle, config: &BotConfig, raw_line: &str) -> CoreResult<bool> {
    let Ok(val) = serde_json::from_str::<Value>(raw_line.trim()) else {
        return Ok(false);
    };
    let Some(obj) = val.as_object() else {
        return Ok(false);
    };
    let Some(harness) = obj.get("harness").and_then(Value::as_str) else {
        return Ok(false);
    };
    if !is_valid_harness(harness) {
        return Ok(false);
    }
    let Some(payload) = obj.get("payload").and_then(Value::as_object) else {
        return Ok(false);
    };
    let env: BTreeMap<String, String> = std::env::vars().collect();
    let secrets = collect_runtime_secrets(config, &env);
    let event_name: String = opt_clean_str(payload, &["hook_event_name", "hookEventName"])
        .unwrap_or_default()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| *c != '-' && *c != '_')
        .collect();
    let finalize_event = matches!(
        event_name.as_str(),
        "stop" | "sessionend" | "taskcomplete" | "turncomplete" | "done" | "idle" | "close"
    );
    let session_start = event_name == "sessionstart";
    let terminal_id = opt_clean_str(obj, &["terminalId"])
        .or_else(|| opt_clean_str(payload, &["terminal_id"]));
    let machine = terminal_id
        .as_deref()
        .and_then(|t| t.split_once('/').map(|(m, _)| m.to_string()));
    let host_id = opt_clean_str(payload, &["host_id"]).or(machine);
    let space_id = opt_clean_str(payload, &["space_id", "spaceId"]);
    let cwd = opt_clean_str(payload, &["cwd"]);
    let session_id = opt_clean_str(payload, &["session_id", "sessionId"]);
    let instance_id = opt_clean_str(payload, &["instance_id"]);
    let previous_head = opt_clean_str(payload, &["previous_head"]);
    let test_exit_code = payload.get("test_exit_code").and_then(Value::as_i64);

    let main_path = opt_clean_str(payload, &["transcript_path", "transcriptPath"]);
    let child_path = opt_clean_str(payload, &["agent_transcript_path"]);
    let mut handled = false;
    if let Some(ref p) = main_path {
        let _ = tail_transcript(
            db,
            config,
            &secrets,
            TranscriptSource {
                harness: harness.to_string(),
                path: PathBuf::from(p),
                host_id: host_id.clone(),
                space_id: space_id.clone(),
                terminal_id: terminal_id.clone(),
                instance_id: instance_id.clone(),
                native_session_id: session_id.clone(),
                cwd: cwd.clone(),
                repo_slug: None,
                bot_id: None,
            },
            TailOptions {
                finalize: finalize_event,
                session_start,
                previous_head: previous_head.clone(),
                test_exit_code,
            },
        )?;
        handled = true;
    }
    if let Some(ref cp) = child_path
        && main_path.as_deref() != Some(cp.as_str())
    {
        let _ = tail_transcript(
            db,
            config,
            &secrets,
            TranscriptSource {
                harness: harness.to_string(),
                path: PathBuf::from(cp),
                host_id,
                space_id,
                terminal_id,
                instance_id: None,
                native_session_id: None,
                cwd,
                repo_slug: None,
                bot_id: None,
            },
            TailOptions {
                finalize: true,
                session_start,
                previous_head,
                test_exit_code,
            },
        )?;
        handled = true;
    }
    Ok(handled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::load_bot_config;
    use uuid::Uuid;

    #[test]
    fn handle_hook_event_and_backfill_extract_corrections_and_dedup() {
        let root = std::env::temp_dir().join(format!("herdr-harvest-{}", Uuid::new_v4()));
        let cfg_dir = root.join("config");
        let state_dir = root.join("state");
        let home_dir = root.join("home");
        let proj = home_dir.join(".claude").join("projects").join("demo");
        fs::create_dir_all(&proj).unwrap();
        let config = load_bot_config(&cfg_dir, &state_dir, "main").unwrap();
        let db = DbHandle::open_in_memory().unwrap();

        let tx_file = proj.join("session.jsonl");
        let line1 = json!({
            "type": "user",
            "role": "user",
            "cwd": root.display().to_string(),
            "message": { "role": "user", "content": "please fix build" },
            "timestamp": 1_700_000_000_000u64
        });
        let line2 = json!({
            "type": "user",
            "role": "user",
            "message": { "role": "user", "content": "不要改 config，应该用 env" },
            "timestamp": 1_700_000_001_000u64
        });
        let line3 = json!({
            "type": "assistant",
            "role": "assistant",
            "message": { "role": "assistant", "content": [{ "type": "text", "text": "Done" }] },
            "timestamp": 1_700_000_002_000u64
        });
        fs::write(&tx_file, format!("{line1}\n{line2}\n{line3}\n")).unwrap();

        let hook = json!({
            "harness": "claude",
            "payload": {
                "hook_event_name": "Stop",
                "transcript_path": tx_file.display().to_string(),
                "test_exit_code": 0
            }
        })
        .to_string();
        assert!(handle_hook_event(&db, &config, &hook).unwrap());

        let (ep_count, corr_count): (i64, i64) = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row("SELECT COUNT(*) FROM episodes", [], |r| r.get(0))
                        .unwrap(),
                    conn.query_row(
                        "SELECT COUNT(*) FROM ingest_records WHERE kind = 'user_correction'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap(),
                ))
            })
            .unwrap();
        assert_eq!(ep_count, 1);
        assert_eq!(corr_count, 1);

        // Second hook on unchanged file imports nothing new.
        assert!(handle_hook_event(&db, &config, &hook).unwrap());
        let total_records: i64 = db
            .with_conn(|conn| {
                Ok(conn
                    .query_row("SELECT COUNT(*) FROM ingest_records", [], |r| r.get(0))
                    .unwrap())
            })
            .unwrap();
        assert_eq!(total_records, 3);

        // Malformed line returns Ok(false).
        assert!(!handle_hook_event(&db, &config, "not-json").unwrap());

        // Backfill scans the same file and skips duplicating records.
        let bf = backfill_transcripts(&db, &config, 3650, &home_dir).unwrap();
        assert_eq!(bf.files, 1);
        assert_eq!(bf.imported, 0);

        let _ = fs::remove_dir_all(&root);
    }
}
