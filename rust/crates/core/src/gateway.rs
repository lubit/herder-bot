use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use serde_json::{Map, Value, json};
use url::Url;
use uuid::Uuid;

use crate::adapters::{ModelStreamChunk, ModelStreamRequest};
use crate::config::{BotDescriptor, ResolvedGatewayConfig, assert_contained_path};
use crate::db::{DbHandle, now_ms};
use crate::effort::resolve_effective_effort;
use crate::memory::{
    MemoryAccess, MemorySearchOptions, episode_scope_record, repo_pitfalls_in,
    sanitize_repo_slug, search_memory_in,
};
use crate::memory_ops::{EpisodeInput, distill_episode};
use crate::pool::{CancelToken, StreamError};
use crate::redact::{redact_text, strip_vt};
use crate::repo_id::RepositoryScope;
use herdr_bot_protocol::ToolEventPayload;

const MAX_TOOL_CHARS: usize = 32_000;
const MAX_READ_BYTES: usize = 32 * 1024;
const MAX_GREP_FILE_BYTES: u64 = 256 * 1024;
const MAX_GREP_FILES: usize = 200;
const MAX_ERROR_BYTES: usize = 4 * 1024;

#[derive(Clone)]
pub struct GatewayToolContext {
    pub bot_id: String,
    pub bot_dir: PathBuf,
    pub bot_descriptor: BotDescriptor,
    pub cwd: PathBuf,
    pub home_dir: PathBuf,
    pub secrets: Vec<String>,
    pub db: Option<DbHandle>,
    pub memory_dir: Option<PathBuf>,
    pub repositories: Option<RepositoryScope>,
}

struct ToolCall {
    id: String,
    name: String,
    arguments: String,
}

struct GatewayRound {
    assistant: Value,
    calls: Vec<ToolCall>,
    has_reply: bool,
}

struct ToolDef {
    name: &'static str,
    description: &'static str,
    schema: Value,
}

fn extract_proxy_secrets(proxy: Option<&str>) -> Vec<String> {
    let Some(raw) = proxy.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(url) = Url::parse(raw) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if !url.username().is_empty() {
        out.push(url.username().to_string());
    }
    if let Some(pw) = url.password()
        && !pw.is_empty()
    {
        out.push(pw.to_string());
    }
    out
}

fn clean_text(text: &str, literals: &[String], secrets: &[String]) -> String {
    let mut plain = strip_vt(text);
    for lit in literals {
        if !lit.is_empty() {
            plain = plain.replace(lit, "[REDACTED]");
        }
    }
    let redacted = redact_text(&plain, secrets);
    redacted.chars().take(MAX_TOOL_CHARS).collect()
}

fn build_credential_literals(config: &ResolvedGatewayConfig) -> (Vec<String>, Vec<String>) {
    let mut creds = Vec::new();
    if !config.api_key.is_empty() {
        creds.push(config.api_key.clone());
    }
    creds.extend(extract_proxy_secrets(config.proxy.as_deref()));

    let mut literals = Vec::new();
    for secret in &creds {
        let stripped = strip_vt(secret);
        if !stripped.is_empty() {
            literals.push(stripped);
        }
        if let Ok(json_str) = serde_json::to_string(secret)
            && json_str.len() >= 2
        {
            let inner = json_str[1..json_str.len() - 1].to_string();
            if !inner.is_empty() {
                literals.push(inner);
            }
        }
    }
    literals.sort_by_key(|b| std::cmp::Reverse(b.len()));
    literals.dedup();
    (creds, literals)
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn allowed_file_roots(ctx: &GatewayToolContext) -> Option<Vec<PathBuf>> {
    if ctx.bot_descriptor.bot_id == "main" && ctx.bot_descriptor.allowed_repos.is_none() {
        return None;
    }
    let mut roots = vec![ctx.bot_descriptor.home.clone()];
    if let Some(ref repos) = ctx.bot_descriptor.allowed_repos {
        for r in repos {
            if !roots.contains(r) {
                roots.push(r.clone());
            }
        }
    }
    Some(roots)
}

fn resolve_tool_path(raw: &str, ctx: &GatewayToolContext) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err("Expected a nonempty path without NUL bytes".to_string());
    }
    let candidate = Path::new(raw);
    let resolved = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        ctx.cwd.join(candidate)
    };
    if let Some(roots) = allowed_file_roots(ctx) {
        for root in &roots {
            if assert_contained_path(root, &resolved).is_ok()
                && let (Ok(real_root), Ok(real_target)) =
                    (fs::canonicalize(root), fs::canonicalize(&resolved))
                && real_target.starts_with(&real_root)
            {
                return Ok(real_target);
            }
        }
        return Err("Path is outside allowed bot directories".to_string());
    }
    Ok(resolved)
}

fn ensure_not_private_settings(path: &Path, home_dir: &Path) -> Result<(), String> {
    let private = home_dir.join(".claude").join("settings.json");
    if path == private {
        return Err("File contains private credentials".to_string());
    }
    if let Ok(real_target) = fs::canonicalize(path) {
        if real_target == private {
            return Err("File contains private credentials".to_string());
        }
        if let Ok(real_private) = fs::canonicalize(&private)
            && real_target == real_private
        {
            return Err("File contains private credentials".to_string());
        }
    }
    Ok(())
}

fn read_text_file(
    path: &Path,
    home_dir: &Path,
    max_file_bytes: Option<u64>,
) -> Result<String, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("Stat failed: {e}"))?;
    if !meta.is_file() {
        return Err("Expected a regular file".to_string());
    }
    ensure_not_private_settings(path, home_dir)?;
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|e| format!("Open failed: {e}"))?;
    let info = file.metadata().map_err(|e| format!("Stat failed: {e}"))?;
    if !info.is_file() {
        return Err("Expected a regular file".to_string());
    }
    if let Some(limit) = max_file_bytes
        && info.len() > limit
    {
        return Err("File exceeds the search size limit".to_string());
    }
    let mut buf = Vec::new();
    let cap = max_file_bytes.unwrap_or(1024 * 1024).min(1024 * 1024);
    (&mut file)
        .take(cap)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Read failed: {e}"))?;
    if buf.iter().take(8192).any(|&b| b == 0) {
        return Err("Cannot read a binary file".to_string());
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn read_lines_tool(path: &Path, home_dir: &Path, offset: usize, limit: usize) -> Result<String, String> {
    let text = read_text_file(path, home_dir, None)?;
    let mut out = String::new();
    let mut skip = offset.saturating_sub(1);
    let mut remaining = limit;
    for chunk in text.split_inclusive('\n') {
        if skip > 0 {
            skip -= 1;
            continue;
        }
        if remaining == 0 {
            break;
        }
        remaining -= 1;
        out.push_str(chunk);
        if out.len() >= MAX_READ_BYTES {
            break;
        }
    }
    Ok(truncate_utf8_bytes(&out, MAX_READ_BYTES))
}

fn list_dir_tool(path: &Path, limit: usize) -> Result<String, String> {
    let mut entries = Vec::new();
    let rd = fs::read_dir(path).map_err(|e| format!("Read dir failed: {e}"))?;
    for item in rd {
        let Ok(entry) = item else { continue };
        let Ok(ft) = entry.file_type() else { continue };
        let kind = if ft.is_dir() {
            "dir"
        } else if ft.is_file() {
            "file"
        } else {
            continue;
        };
        entries.push(format!("{kind}\t{}", entry.file_name().to_string_lossy()));
        if entries.len() >= limit {
            break;
        }
    }
    Ok(entries.join("\n"))
}

fn should_skip_dir_name(name: &str) -> bool {
    name == ".git" || name == "node_modules"
}

fn collect_grep_files(dir: &Path, out: &mut Vec<PathBuf>) {
    if out.len() >= MAX_GREP_FILES {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        if out.len() >= MAX_GREP_FILES {
            return;
        }
        let name = entry.file_name();
        let name_s = name.to_string_lossy();
        if should_skip_dir_name(&name_s) {
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        let p = entry.path();
        if ft.is_dir() {
            collect_grep_files(&p, out);
        } else if ft.is_file() {
            out.push(p);
        }
    }
}

fn grep_files_tool(path: &Path, home_dir: &Path, pattern: &str, limit: usize) -> Result<String, String> {
    if pattern.is_empty() {
        return Err("Expected a nonempty search pattern".to_string());
    }
    if path
        .components()
        .any(|c| should_skip_dir_name(&c.as_os_str().to_string_lossy()))
    {
        return Ok(String::new());
    }
    let meta = fs::symlink_metadata(path).map_err(|e| format!("Stat failed: {e}"))?;
    let files = if meta.is_dir() {
        let mut collected = Vec::new();
        collect_grep_files(path, &mut collected);
        collected
    } else if meta.is_file() {
        vec![path.to_path_buf()]
    } else {
        return Err("Expected a regular file or directory".to_string());
    };
    let mut matches = Vec::new();
    let mut chars = 0usize;
    for file in files {
        let Ok(info) = fs::symlink_metadata(&file) else {
            continue;
        };
        if !info.is_file() || info.len() > MAX_GREP_FILE_BYTES {
            continue;
        }
        let Ok(text) = read_text_file(&file, home_dir, Some(MAX_GREP_FILE_BYTES)) else {
            continue;
        };
        for (idx, line) in text.lines().enumerate() {
            if !line.contains(pattern) {
                continue;
            }
            let entry = format!("{}:{}: {line}", file.display(), idx + 1);
            chars += entry.len() + 1;
            matches.push(entry);
            if matches.len() >= limit || chars >= MAX_TOOL_CHARS {
                return Ok(matches.join("\n"));
            }
        }
    }
    Ok(matches.join("\n"))
}

fn positive_int(val: Option<&Value>, fallback: usize, max: usize) -> Result<usize, String> {
    let Some(val) = val else {
        return Ok(fallback);
    };
    let Some(n) = val.as_u64() else {
        return Err("Expected a positive integer".to_string());
    };
    if n < 1 {
        return Err("Expected a positive integer".to_string());
    }
    Ok((n as usize).min(max))
}

fn tool_definitions(ctx: &GatewayToolContext) -> Vec<ToolDef> {
    let mut defs = vec![
        ToolDef {
            name: "list_projects",
            description: "Read the index of open Herdr projects.",
            schema: json!({ "type": "object", "properties": {}, "required": [] }),
        },
        ToolDef {
            name: "read_file",
            description: "Read lines from a local text file. Line numbers start at 1.",
            schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "offset_line": { "type": "integer", "minimum": 1, "default": 1 },
                    "limit_lines": { "type": "integer", "minimum": 1, "maximum": 500, "default": 200 }
                },
                "required": ["path"]
            }),
        },
        ToolDef {
            name: "list_dir",
            description: "List local directory entries with their file types.",
            schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 300, "default": 100 }
                },
                "required": ["path"]
            }),
        },
        ToolDef {
            name: "grep_files",
            description: "Search local text files recursively for a literal substring.",
            schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "pattern": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "default": 50 }
                },
                "required": ["path", "pattern"]
            }),
        },
    ];
    if ctx.db.is_some() {
        defs.push(ToolDef {
            name: "memory_search",
            description: "Search remembered engineering lessons and user preferences.",
            schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "repo_slug": { "type": "string" },
                    "canonical_repo_id": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 10 }
                },
                "required": ["query"]
            }),
        });
        defs.push(ToolDef {
            name: "repo_pitfalls",
            description: "Read known pitfalls and corrections for a repository.",
            schema: json!({
                "type": "object",
                "properties": {
                    "repo_slug": { "type": "string" },
                    "canonical_repo_id": { "type": "string" },
                    "cwd": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 20 }
                },
                "required": []
            }),
        });
        defs.push(ToolDef {
            name: "record_lesson",
            description: "Record an engineering lesson or pitfall.",
            schema: json!({
                "type": "object",
                "properties": {
                    "episode_id": { "type": "string" },
                    "title": { "type": "string" },
                    "goal": { "type": "string" },
                    "summary_md": { "type": "string" },
                    "pitfalls_md": { "type": "string" },
                    "repo_slug": { "type": "string" },
                    "canonical_repo_id": { "type": "string" },
                    "verified_level": { "type": "string", "enum": ["verified", "pitfall", "unverified"] },
                    "user_corrections": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["title", "goal", "summary_md"]
            }),
        });
    }
    if let Some(ref allowed) = ctx.bot_descriptor.allowed_tools {
        let allowed_set: HashSet<&str> = allowed.iter().map(String::as_str).collect();
        defs.retain(|d| allowed_set.contains(d.name));
    }
    defs
}

fn execute_tool(name: &str, args: &Map<String, Value>, ctx: &GatewayToolContext) -> Result<String, String> {
    if let Some(ref allowed) = ctx.bot_descriptor.allowed_tools
        && !allowed.iter().any(|t| t == name)
    {
        return Err(format!("Permission denied for tool: {name}"));
    }
    match name {
        "list_projects" => {
            let path = ctx.bot_dir.join("projects.md");
            if path.is_file() {
                read_lines_tool(&path, &ctx.home_dir, 1, usize::MAX)
            } else {
                Ok("No project index is available.".to_string())
            }
        }
        "read_file" => {
            let raw = args.get("path").and_then(Value::as_str).unwrap_or("");
            let path = resolve_tool_path(raw, ctx)?;
            let offset = positive_int(args.get("offset_line"), 1, usize::MAX)?;
            let limit = positive_int(args.get("limit_lines"), 200, 500)?;
            read_lines_tool(&path, &ctx.home_dir, offset, limit)
        }
        "list_dir" => {
            let raw = args.get("path").and_then(Value::as_str).unwrap_or("");
            let path = resolve_tool_path(raw, ctx)?;
            let limit = positive_int(args.get("limit"), 100, 300)?;
            list_dir_tool(&path, limit)
        }
        "grep_files" => {
            let raw = args.get("path").and_then(Value::as_str).unwrap_or("");
            let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or("");
            let path = resolve_tool_path(raw, ctx)?;
            let limit = positive_int(args.get("limit"), 50, usize::MAX)?;
            grep_files_tool(&path, &ctx.home_dir, pattern, limit)
        }
        "memory_search" => {
            let db = ctx.db.as_ref().ok_or("Memory service unavailable")?;
            let query = args.get("query").and_then(Value::as_str).unwrap_or("");
            let repo_slug = args
                .get("repo_slug")
                .and_then(Value::as_str)
                .and_then(sanitize_repo_slug);
            let canonical_hint = args
                .get("canonical_repo_id")
                .and_then(Value::as_str)
                .or(repo_slug.as_deref());
            let canonical = ctx
                .repositories
                .as_ref()
                .and_then(|s| s.resolve(canonical_hint));
            let limit = positive_int(args.get("limit"), 10, 50)?;
            let allowed_ids = ctx
                .repositories
                .as_ref()
                .and_then(|s| s.ids.as_deref());
            let access = MemoryAccess {
                bot_id: &ctx.bot_id,
                allowed_repo_ids: allowed_ids,
            };
            let hits = db
                .with_conn(|conn| {
                    search_memory_in(
                        conn,
                        &MemorySearchOptions {
                            query,
                            repo_slug: repo_slug.as_deref(),
                            canonical_repo_id: canonical.as_deref(),
                            limit,
                            only_repo: false,
                            pitfalls_only: false,
                        },
                        &access,
                        &ctx.secrets,
                    )
                })
                .map_err(|e| e.to_string())?;
            let payload: Vec<Value> = hits
                .into_iter()
                .map(|h| {
                    json!({
                        "episode_id": h.episode_id,
                        "repo_slug": h.repo_slug,
                        "title": h.title,
                        "verified_level": h.verified_level,
                        "summary_md": h.summary_md,
                        "pitfalls_md": h.pitfalls_md,
                        "score": h.score,
                    })
                })
                .collect();
            serde_json::to_string(&payload).map_err(|e| e.to_string())
        }
        "repo_pitfalls" => {
            let db = ctx.db.as_ref().ok_or("Memory service unavailable")?;
            let hint = args
                .get("canonical_repo_id")
                .and_then(Value::as_str)
                .or_else(|| args.get("repo_slug").and_then(Value::as_str))
                .or_else(|| args.get("cwd").and_then(Value::as_str));
            let canonical = ctx.repositories.as_ref().and_then(|s| s.resolve(hint));
            let slug = args
                .get("repo_slug")
                .and_then(Value::as_str)
                .unwrap_or("");
            let limit = positive_int(args.get("limit"), 20, 50)?;
            let allowed_ids = ctx
                .repositories
                .as_ref()
                .and_then(|s| s.ids.as_deref());
            let access = MemoryAccess {
                bot_id: &ctx.bot_id,
                allowed_repo_ids: allowed_ids,
            };
            let (pitfalls, corrections) = db
                .with_conn(|conn| {
                    repo_pitfalls_in(
                        conn,
                        (!slug.is_empty()).then_some(slug),
                        canonical.as_deref(),
                        limit,
                        &access,
                        &ctx.secrets,
                    )
                })
                .map_err(|e| e.to_string())?;
            serde_json::to_string(&json!({
                "pitfalls": pitfalls,
                "user_corrections": corrections,
            }))
            .map_err(|e| e.to_string())
        }
        "record_lesson" => {
            let db = ctx.db.as_ref().ok_or("Memory service unavailable")?;
            let memory_dir = ctx
                .memory_dir
                .as_deref()
                .ok_or("Memory directory unavailable")?;
            let episode_id = args
                .get("episode_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("ep-{}", &Uuid::new_v4().simple().to_string()[..16]));
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let goal = args
                .get("goal")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let summary_md = args
                .get("summary_md")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let pitfalls_md = args
                .get("pitfalls_md")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let repo_slug = args
                .get("repo_slug")
                .and_then(Value::as_str)
                .and_then(sanitize_repo_slug);
            let canonical_hint = args
                .get("canonical_repo_id")
                .and_then(Value::as_str)
                .or(repo_slug.as_deref());
            let canonical = ctx
                .repositories
                .as_ref()
                .and_then(|s| s.resolve(canonical_hint));
            let verified_level = args
                .get("verified_level")
                .and_then(Value::as_str)
                .unwrap_or("unverified")
                .to_string();
            let user_corrections = args
                .get("user_corrections")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let scope_rec = episode_scope_record(
                &ctx.bot_id,
                if canonical.is_some() {
                    "repo_shared"
                } else {
                    "bot_private"
                },
                canonical.as_deref(),
                "lesson",
            );
            let row = distill_episode(
                db,
                memory_dir,
                &ctx.secrets,
                EpisodeInput {
                    episode_id,
                    host_id: "local".to_string(),
                    space_id: None,
                    repo_slug,
                    harness: "shell".to_string(),
                    title,
                    goal,
                    summary_md,
                    pitfalls_md,
                    verified_level,
                    user_corrections,
                    git_commits: vec![scope_rec],
                    created_at: now_ms(),
                },
            )
            .map_err(|e| e.to_string())?;
            serde_json::to_string(&json!({
                "ok": true,
                "episode_id": row.episode_id,
                "md_path": row.md_path,
            }))
            .map_err(|e| e.to_string())
        }
        _ => Err(format!("Unknown tool: {name}")),
    }
}

/// Splits OpenAI `<think>...</think>` blocks out of streamed content while ignoring tags inside
/// Markdown fenced code blocks and inline code spans (matching TS `OpenAiContentSplitter`).
pub(crate) struct OpenAiContentSplitter {
    pending: String,
    thinking: bool,
    indent: i32,
    marker: Option<(char, usize)>,
    fence: Option<(char, usize)>,
    fence_candidate: Option<(char, usize)>,
    inline_ticks: usize,
    escaped: bool,
    after_cr: bool,
}

impl Default for OpenAiContentSplitter {
    fn default() -> Self {
        Self::new()
    }
}

impl OpenAiContentSplitter {
    pub(crate) fn new() -> Self {
        Self {
            pending: String::new(),
            thinking: false,
            indent: 0,
            marker: None,
            fence: None,
            fence_candidate: None,
            inline_ticks: 0,
            escaped: false,
            after_cr: false,
        }
    }

    pub(crate) fn push(&mut self, part: &str, done: bool) -> Vec<(bool, String)> {
        let input = if self.pending.is_empty() {
            part.to_string()
        } else {
            let mut s = std::mem::take(&mut self.pending);
            s.push_str(part);
            s
        };
        let mut out = Vec::new();
        let mut start = 0usize;
        let mut index = 0usize;
        let bytes = input.as_bytes();
        while index < bytes.len() {
            let tag = if self.thinking { "</think>" } else { "<think>" };
            let can_open = self.indent >= 0
                && self.marker.is_none()
                && self.fence.is_none()
                && self.inline_ticks == 0;
            if bytes[index] == b'<' && (self.thinking || can_open) {
                let tail = &input[index..];
                if tail.starts_with(tag) {
                    if index > start {
                        out.push((self.thinking, input[start..index].to_string()));
                    }
                    self.thinking = !self.thinking;
                    self.indent = -1;
                    self.after_cr = false;
                    index += tag.len();
                    start = index;
                    continue;
                }
                if !done && tail.len() < tag.len() && tag.starts_with(tail) {
                    self.pending = tail.to_string();
                    break;
                }
            }
            let ch = input[index..].chars().next().unwrap();
            if !self.thinking {
                self.track_markdown(ch);
            }
            index += ch.len_utf8();
        }
        if index > start {
            out.push((self.thinking, input[start..index].to_string()));
        }
        out
    }

    fn track_markdown(&mut self, ch: char) {
        if let Some((mc, len)) = self.marker
            && mc == ch
        {
            self.marker = Some((mc, len + 1));
            return;
        }
        self.finish_marker();
        let after_cr = self.after_cr;
        self.after_cr = ch == '\r';
        if ch == '\r' || ch == '\n' {
            if ch == '\n' && after_cr {
                return;
            }
            if let Some(fc) = self.fence_candidate {
                self.fence = if self.fence.is_some() { None } else { Some(fc) };
                self.inline_ticks = 0;
            } else if self.indent >= 0 {
                self.inline_ticks = 0;
            }
            self.fence_candidate = None;
            self.indent = 0;
            self.escaped = false;
            return;
        }
        if let Some((fc_char, _)) = self.fence_candidate {
            let invalid = if self.fence.is_some() {
                ch != ' ' && ch != '\t'
            } else {
                fc_char == '`' && ch == '`'
            };
            if invalid {
                self.fence_candidate = None;
            }
        }
        if ch == '`' || ch == '~' {
            let fence_marker =
                self.indent >= 0 && self.fence.is_none_or(|(fc, _)| fc == ch);
            let inline_marker =
                self.fence.is_none() && ch == '`' && (!self.escaped || self.inline_ticks > 0);
            if fence_marker || inline_marker {
                self.marker = Some((ch, 1));
                return;
            }
        }
        self.escaped = ch == '\\' && !self.escaped && self.fence.is_none() && self.inline_ticks == 0;
        self.indent = if ch == ' ' && self.indent >= 0 && self.indent < 3 {
            self.indent + 1
        } else {
            -1
        };
    }

    fn finish_marker(&mut self) {
        let Some((mc, len)) = self.marker.take() else {
            return;
        };
        if self.indent >= 0
            && len >= 3
            && match self.fence {
                Some((_, flen)) => len >= flen,
                None => self.inline_ticks == 0,
            }
        {
            self.fence_candidate = Some((mc, len));
        }
        if self.fence.is_none() && mc == '`' {
            if self.inline_ticks == 0 {
                self.inline_ticks = len;
            } else if self.inline_ticks == len {
                self.inline_ticks = 0;
            }
        }
        self.indent = -1;
        self.escaped = false;
    }
}

fn check_response_error(frame: &Map<String, Value>) -> Result<(), String> {
    if frame.get("type").and_then(Value::as_str) == Some("error")
        || frame.get("error").is_some_and(|v| !v.is_null())
    {
        let err_val = frame.get("error");
        let msg = err_val
            .and_then(Value::as_object)
            .and_then(|o| o.get("message"))
            .and_then(Value::as_str)
            .or_else(|| err_val.and_then(Value::as_str))
            .or_else(|| frame.get("message").and_then(Value::as_str))
            .unwrap_or("Gateway reported an error");
        return Err(msg.to_string());
    }
    Ok(())
}

async fn read_error_body(
    mut response: reqwest::Response,
    cancel: &CancelToken,
) -> Result<String, StreamError> {
    let mut buf = Vec::new();
    while buf.len() < MAX_ERROR_BYTES {
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(StreamError::Cancelled),
            chunk = response.chunk() => chunk,
        };
        match next {
            Ok(Some(bytes)) => {
                let take = (MAX_ERROR_BYTES - buf.len()).min(bytes.len());
                buf.extend_from_slice(&bytes[..take]);
            }
            Ok(None) => break,
            Err(_) => break,
        }
    }
    Ok(String::from_utf8_lossy(&buf).trim().to_string())
}

async fn read_response_frames(
    mut response: reqwest::Response,
    cancel: &CancelToken,
) -> Result<Vec<Map<String, Value>>, StreamError> {
    let is_json = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .is_some_and(|ct| ct.trim().eq_ignore_ascii_case("application/json"));
    if is_json {
        let bytes = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(StreamError::Cancelled),
            b = response.bytes() => b.map_err(|e| StreamError::Failed(e.to_string()))?,
        };
        let val: Value =
            serde_json::from_slice(&bytes).map_err(|_| StreamError::Failed("Invalid JSON response".into()))?;
        let obj = val
            .as_object()
            .cloned()
            .ok_or_else(|| StreamError::Failed("Invalid JSON response".into()))?;
        return Ok(vec![obj]);
    }

    let mut frames = Vec::new();
    let mut line_buf = Vec::new();
    let mut pending_data = Vec::new();
    let mut current_event = String::new();

    let mut process_line = |line: &str| -> Result<bool, StreamError> {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            if !pending_data.is_empty() {
                return Err(StreamError::Failed("Invalid SSE JSON frame".into()));
            }
            current_event.clear();
        } else if let Some(rest) = line.strip_prefix("event:") {
            current_event = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("data:") {
            let data = rest.trim_start();
            if data.trim_end() == "[DONE]" {
                return Ok(true);
            }
            pending_data.push(data.to_string());
            let joined = pending_data.join("\n");
            if let Ok(parsed) = serde_json::from_str::<Value>(&joined) {
                pending_data.clear();
                if let Some(mut obj) = parsed.as_object().cloned() {
                    if !current_event.is_empty() && !obj.contains_key("type") {
                        obj.insert("type".to_string(), Value::String(current_event.clone()));
                    }
                    frames.push(obj);
                }
            }
        }
        Ok(false)
    };

    let mut done = false;
    while !done {
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(StreamError::Cancelled),
            chunk = response.chunk() => chunk.map_err(|e| StreamError::Failed(e.to_string()))?,
        };
        let Some(bytes) = next else { break };
        line_buf.extend_from_slice(&bytes);
        while let Some(nl) = line_buf.iter().position(|&b| b == b'\n') {
            let raw_line = line_buf.drain(..=nl).collect::<Vec<u8>>();
            let line = String::from_utf8_lossy(&raw_line[..raw_line.len() - 1]);
            if process_line(&line)? {
                done = true;
                break;
            }
        }
    }
    if !done && !line_buf.is_empty() {
        let line = String::from_utf8_lossy(&line_buf);
        let _ = process_line(&line)?;
    }
    if !done && !pending_data.is_empty() {
        return Err(StreamError::Failed("Invalid SSE JSON frame".into()));
    }
    Ok(frames)
}

fn process_anthropic_frames<F>(
    frames: &[Map<String, Value>],
    default_model: &str,
    on_chunk: &mut F,
) -> Result<GatewayRound, String>
where
    F: FnMut(ModelStreamChunk),
{
    let mut blocks: BTreeMap<usize, Map<String, Value>> = BTreeMap::new();
    let mut tool_inputs: BTreeMap<usize, String> = BTreeMap::new();

    for frame in frames {
        check_response_error(frame)?;
        let ftype = frame.get("type").and_then(Value::as_str).unwrap_or("");
        if ftype == "message_start" || frame.get("content").is_some_and(Value::is_array) {
            let model = frame
                .get("message")
                .and_then(Value::as_object)
                .and_then(|m| m.get("model"))
                .and_then(Value::as_str)
                .or_else(|| frame.get("model").and_then(Value::as_str))
                .filter(|s| !s.is_empty())
                .unwrap_or(default_model);
            on_chunk(ModelStreamChunk::Meta {
                provider: "gateway".to_string(),
                model: model.to_string(),
            });
            if let Some(arr) = frame.get("content").and_then(Value::as_array) {
                for (idx, item) in arr.iter().enumerate() {
                    if let Some(obj) = item.as_object() {
                        emit_anthropic_block(obj, on_chunk);
                        blocks.insert(idx, obj.clone());
                    }
                }
            }
            continue;
        }
        if ftype == "message_stop" {
            break;
        }
        let idx = frame.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
        if ftype == "content_block_start" {
            if let Some(obj) = frame.get("content_block").and_then(Value::as_object) {
                emit_anthropic_block(obj, on_chunk);
                blocks.insert(idx, obj.clone());
            }
        } else if ftype == "content_block_delta"
            && let Some(delta) = frame.get("delta").and_then(Value::as_object)
        {
            match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                "input_json_delta" => {
                    let part = delta.get("partial_json").and_then(Value::as_str).unwrap_or("");
                    tool_inputs.entry(idx).or_default().push_str(part);
                }
                dt @ ("signature_delta" | "thinking_delta" | "text_delta") => {
                    let btype = if dt == "text_delta" { "text" } else { "thinking" };
                    let key = if dt == "signature_delta" {
                        "signature"
                    } else {
                        btype
                    };
                    let part = delta.get(key).and_then(Value::as_str).unwrap_or("");
                    let block = blocks.entry(idx).or_insert_with(|| {
                        let mut m = Map::new();
                        m.insert("type".to_string(), Value::String(btype.to_string()));
                        m
                    });
                    let mut existing = block
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    existing.push_str(part);
                    block.insert(key.to_string(), Value::String(existing));
                    if !part.is_empty() && key != "signature" {
                        if key == "text" {
                            on_chunk(ModelStreamChunk::Delta {
                                text: part.to_string(),
                            });
                        } else {
                            on_chunk(ModelStreamChunk::ThinkingDelta {
                                text: part.to_string(),
                                source: Some("gateway".to_string()),
                            });
                        }
                    }
                }
                _ => {}
            }
        }
    }

    let mut calls = Vec::new();
    let mut content = Vec::new();
    let mut has_reply = false;
    for (idx, mut block) in blocks {
        let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
        if btype == "tool_use" {
            let id = block.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let name = block.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            if id.is_empty() || name.is_empty() {
                return Err("Incomplete Anthropic tool call".to_string());
            }
            let args = tool_inputs
                .remove(&idx)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    block
                        .get("input")
                        .cloned()
                        .unwrap_or_else(|| json!({}))
                        .to_string()
                });
            let parsed_input = serde_json::from_str::<Value>(&args)
                .ok()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            block.insert("input".to_string(), parsed_input);
            calls.push(ToolCall {
                id,
                name,
                arguments: args,
            });
            content.push(Value::Object(block));
        } else {
            if btype == "text" && block.get("text").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
                has_reply = true;
            }
            if btype != "thinking"
                || block
                    .get("signature")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            {
                content.push(Value::Object(block));
            }
        }
    }
    Ok(GatewayRound {
        assistant: json!({ "role": "assistant", "content": content }),
        calls,
        has_reply,
    })
}

fn emit_anthropic_block<F: FnMut(ModelStreamChunk)>(block: &Map<String, Value>, on_chunk: &mut F) {
    match block.get("type").and_then(Value::as_str).unwrap_or("") {
        "thinking" => {
            if let Some(t) = block.get("thinking").and_then(Value::as_str)
                && !t.is_empty()
            {
                on_chunk(ModelStreamChunk::ThinkingDelta {
                    text: t.to_string(),
                    source: Some("gateway".to_string()),
                });
            }
        }
        "text" => {
            if let Some(t) = block.get("text").and_then(Value::as_str)
                && !t.is_empty()
            {
                on_chunk(ModelStreamChunk::Delta {
                    text: t.to_string(),
                });
            }
        }
        _ => {}
    }
}

fn process_openai_frames<F>(
    frames: &[Map<String, Value>],
    on_chunk: &mut F,
) -> Result<GatewayRound, String>
where
    F: FnMut(ModelStreamChunk),
{
    let mut tool_calls: BTreeMap<usize, (String, String, String)> = BTreeMap::new();
    let mut splitter = OpenAiContentSplitter::new();
    let mut reported_model = false;
    let mut reasoning_source: Option<&'static str> = None;
    let mut text = String::new();

    for frame in frames {
        check_response_error(frame)?;
        if !reported_model
            && let Some(model) = frame.get("model").and_then(Value::as_str)
            && !model.is_empty()
        {
            reported_model = true;
            on_chunk(ModelStreamChunk::Meta {
                provider: "gateway".to_string(),
                model: model.to_string(),
            });
        }
        let Some(choice) = frame
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_object)
        else {
            continue;
        };
        let Some(msg) = choice
            .get("delta")
            .and_then(Value::as_object)
            .or_else(|| choice.get("message").and_then(Value::as_object))
        else {
            continue;
        };
        let thinking = msg
            .get("reasoning_content")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| msg.get("reasoning").and_then(Value::as_str).filter(|s| !s.is_empty()));
        if let Some(t) = thinking
            && reasoning_source != Some("tag")
        {
            reasoning_source = Some("native");
            on_chunk(ModelStreamChunk::ThinkingDelta {
                text: t.to_string(),
                source: Some("gateway".to_string()),
            });
        }
        if let Some(c) = msg.get("content").and_then(Value::as_str) {
            for (is_think, chunk) in splitter.push(c, false) {
                if is_think {
                    if reasoning_source.is_none() {
                        reasoning_source = Some("tag");
                    }
                    if reasoning_source == Some("tag") {
                        on_chunk(ModelStreamChunk::ThinkingDelta {
                            text: chunk,
                            source: Some("gateway".to_string()),
                        });
                    }
                } else {
                    text.push_str(&chunk);
                    on_chunk(ModelStreamChunk::Delta { text: chunk });
                }
            }
        }
        if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
            for (pos, raw) in tcs.iter().enumerate() {
                let Some(item) = raw.as_object() else { continue };
                let idx = item.get("index").and_then(Value::as_u64).unwrap_or(pos as u64) as usize;
                let entry = tool_calls.entry(idx).or_default();
                if let Some(id) = item.get("id").and_then(Value::as_str)
                    && !id.is_empty()
                    && entry.0 != id
                {
                    entry.0.push_str(id);
                }
                if let Some(fn_obj) = item.get("function").and_then(Value::as_object) {
                    if let Some(name) = fn_obj.get("name").and_then(Value::as_str)
                        && !name.is_empty()
                        && entry.1 != name
                    {
                        entry.1.push_str(name);
                    }
                    if let Some(args) = fn_obj.get("arguments").and_then(Value::as_str) {
                        entry.2.push_str(args);
                    }
                }
            }
        }
    }
    for (is_think, chunk) in splitter.push("", true) {
        if is_think {
            if reasoning_source.is_none() {
                reasoning_source = Some("tag");
            }
            if reasoning_source == Some("tag") {
                on_chunk(ModelStreamChunk::ThinkingDelta {
                    text: chunk,
                    source: Some("gateway".to_string()),
                });
            }
        } else {
            text.push_str(&chunk);
            on_chunk(ModelStreamChunk::Delta { text: chunk });
        }
    }

    let mut calls = Vec::new();
    let mut assistant_calls = Vec::new();
    for (_, (id, name, args)) in tool_calls {
        if id.is_empty() || name.is_empty() {
            return Err("Incomplete OpenAI tool call".to_string());
        }
        let args_json = if args.is_empty() {
            "{}".to_string()
        } else {
            args.clone()
        };
        assistant_calls.push(json!({
            "id": id,
            "type": "function",
            "function": { "name": name, "arguments": args_json },
        }));
        calls.push(ToolCall {
            id,
            name,
            arguments: args,
        });
    }
    let has_reply = !text.is_empty();
    let assistant = json!({
        "role": "assistant",
        "content": if text.is_empty() { Value::Null } else { Value::String(text) },
        "tool_calls": assistant_calls,
    });
    Ok(GatewayRound {
        assistant,
        calls,
        has_reply,
    })
}

fn endpoint_url(base_url: &str, anthropic: bool) -> Result<String, String> {
    let mut url = Url::parse(base_url).map_err(|e| format!("Invalid gateway URL: {e}"))?;
    let trimmed = url.path().trim_end_matches('/');
    let suffix = if anthropic {
        "/messages"
    } else {
        "/chat/completions"
    };
    let next_path = if trimmed.ends_with("/v1") {
        format!("{trimmed}{suffix}")
    } else {
        format!("{trimmed}/v1{suffix}")
    };
    url.set_path(&next_path);
    Ok(url.to_string())
}

#[allow(clippy::too_many_arguments)]
pub async fn stream_gateway_turn<F>(
    config: &ResolvedGatewayConfig,
    tool_ctx: &GatewayToolContext,
    request: &ModelStreamRequest,
    model_override: &str,
    effort_override: &str,
    cancel: &CancelToken,
    mut on_chunk: F,
) -> Result<(), StreamError>
where
    F: FnMut(ModelStreamChunk),
{
    let (creds, literals) = build_credential_literals(config);
    let mut all_secrets = tool_ctx.secrets.clone();
    for c in creds {
        if !all_secrets.contains(&c) {
            all_secrets.push(c);
        }
    }
    let fail = |msg: String| {
        StreamError::Failed(format!("gateway: {}", clean_text(&msg, &literals, &all_secrets)))
    };

    let model = if model_override.trim().is_empty() {
        config.model.trim()
    } else {
        model_override.trim()
    };
    if model.is_empty() {
        return Err(fail(
            "set a model in bot.toml [gateway].model or use /model gateway <model>".to_string(),
        ));
    }

    let anthropic = config.format.eq_ignore_ascii_case("anthropic");
    let effort = if config.effort_mode == "off" {
        String::new()
    } else {
        resolve_effective_effort("gateway", effort_override).applied
    };
    let budget_tokens = if anthropic && config.effort_mode == "anthropic_thinking" {
        match effort.as_str() {
            "low" => 1024usize,
            "medium" => 4096,
            "high" => 8192,
            _ => 0,
        }
    } else {
        0
    };

    let url = endpoint_url(&config.base_url, anthropic).map_err(fail)?;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if anthropic {
        headers.insert(
            HeaderName::from_static("anthropic-version"),
            HeaderValue::from_static("2023-06-01"),
        );
    }
    if !config.api_key.is_empty() {
        if anthropic && config.auth_header.as_deref() == Some("x-api-key") {
            let val = HeaderValue::from_str(&config.api_key).map_err(|e| fail(e.to_string()))?;
            headers.insert(HeaderName::from_static("x-api-key"), val);
        } else {
            let val = HeaderValue::from_str(&format!("Bearer {}", config.api_key))
                .map_err(|e| fail(e.to_string()))?;
            headers.insert(AUTHORIZATION, val);
        }
    }

    let mut builder = reqwest::Client::builder().redirect(Policy::none());
    if let Some(ref proxy_url) = config.proxy
        && !proxy_url.trim().is_empty()
    {
        let proxy = reqwest::Proxy::all(proxy_url.trim()).map_err(|e| fail(e.to_string()))?;
        builder = builder.proxy(proxy);
    }
    let client = builder.build().map_err(|e| fail(e.to_string()))?;

    let defs = tool_definitions(tool_ctx);
    let tools_json: Vec<Value> = defs
        .iter()
        .map(|d| {
            if anthropic {
                json!({
                    "name": d.name,
                    "description": d.description,
                    "input_schema": d.schema,
                })
            } else {
                json!({
                    "type": "function",
                    "function": {
                        "name": d.name,
                        "description": d.description,
                        "parameters": d.schema,
                    }
                })
            }
        })
        .collect();

    let user_content = if request.dynamic_context.trim().is_empty() {
        request.user_text.clone()
    } else {
        format!("{}\n\n{}", request.dynamic_context, request.user_text)
    };
    let mut messages = Vec::new();
    if !anthropic {
        messages.push(json!({ "role": "system", "content": request.frozen_prefix }));
    }
    for msg in &request.history {
        messages.push(json!({ "role": msg.role, "content": msg.content }));
    }
    messages.push(json!({ "role": "user", "content": user_content }));

    on_chunk(ModelStreamChunk::SessionStatus {
        state: "stateless".to_string(),
        reused: Some(false),
        reason: Some("gateway".to_string()),
    });

    let mut has_reply = false;
    for step in 0..=config.max_tool_steps {
        if cancel.is_cancelled() {
            return Err(StreamError::Cancelled);
        }
        let with_tools = step < config.max_tool_steps && !tools_json.is_empty();
        let mut body = json!({
            "model": model,
            "stream": true,
            "messages": messages,
        });
        if let Some(obj) = body.as_object_mut() {
            if anthropic {
                obj.insert(
                    "max_tokens".to_string(),
                    json!(4096usize.max(budget_tokens + 4096)),
                );
                obj.insert("system".to_string(), json!(request.frozen_prefix));
            }
            if !effort.is_empty() {
                if !anthropic {
                    obj.insert("reasoning_effort".to_string(), json!(effort));
                } else if budget_tokens > 0 {
                    obj.insert(
                        "thinking".to_string(),
                        json!({ "type": "enabled", "budget_tokens": budget_tokens }),
                    );
                } else {
                    obj.insert("output_config".to_string(), json!({ "effort": effort }));
                }
            }
            if with_tools {
                obj.insert("tools".to_string(), Value::Array(tools_json.clone()));
            }
        }

        let response = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(StreamError::Cancelled),
            res = client.post(&url).headers(headers.clone()).json(&body).send() => {
                res.map_err(|e| fail(e.to_string()))?
            }
        };
        if response.status().is_redirection() {
            return Err(fail(format!("HTTP {} redirect blocked", response.status().as_u16())));
        }
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let detail = read_error_body(response, cancel).await?;
            let msg = if detail.is_empty() {
                format!("HTTP {status}")
            } else {
                format!("HTTP {status} · {detail}")
            };
            return Err(fail(msg));
        }

        let frames = read_response_frames(response, cancel)
            .await
            .map_err(|e| match e {
                StreamError::Cancelled => StreamError::Cancelled,
                StreamError::Failed(m) => fail(m),
            })?;
        let round = if anthropic {
            process_anthropic_frames(&frames, model, &mut on_chunk).map_err(fail)?
        } else {
            process_openai_frames(&frames, &mut on_chunk).map_err(fail)?
        };
        has_reply |= round.has_reply;
        if !with_tools || round.calls.is_empty() {
            break;
        }
        messages.push(round.assistant);

        let mut tool_results = Vec::new();
        for call in round.calls {
            if cancel.is_cancelled() {
                return Err(StreamError::Cancelled);
            }
            let summary: String = clean_text(&call.arguments, &literals, &all_secrets)
                .chars()
                .take(120)
                .collect();
            let clean_id = clean_text(&call.id, &literals, &all_secrets);
            let clean_name = clean_text(&call.name, &literals, &all_secrets);
            on_chunk(ModelStreamChunk::ToolEvent(ToolEventPayload {
                id: Some(clean_id.clone()),
                tool: clean_name.clone(),
                tool_kind: None,
                summary: Some(summary.clone()),
                state: "running".to_string(),
                detail: None,
                turn_kind: None,
            }));

            let exec = (|| -> Result<String, String> {
                let raw = if call.arguments.trim().is_empty() {
                    "{}"
                } else {
                    &call.arguments
                };
                let parsed: Value = serde_json::from_str(raw)
                    .map_err(|_| "Tool arguments must be a JSON object".to_string())?;
                let args = parsed
                    .as_object()
                    .ok_or_else(|| "Tool arguments must be a JSON object".to_string())?;
                let out = execute_tool(&call.name, args, tool_ctx)?;
                let mut cleaned = clean_text(&out, &literals, &all_secrets);
                if call.name == "read_file" {
                    cleaned = truncate_utf8_bytes(&cleaned, MAX_READ_BYTES);
                }
                Ok(cleaned)
            })();

            let (content, failed) = match exec {
                Ok(c) => (c, false),
                Err(e) => (clean_text(&e, &literals, &all_secrets), true),
            };
            on_chunk(ModelStreamChunk::ToolEvent(ToolEventPayload {
                id: Some(clean_id),
                tool: clean_name,
                tool_kind: None,
                summary: Some(summary),
                state: if failed { "error" } else { "done" }.to_string(),
                detail: failed.then(|| content.clone()),
                turn_kind: None,
            }));
            if anthropic {
                let mut item = json!({
                    "type": "tool_result",
                    "tool_use_id": call.id,
                    "content": content,
                });
                if failed && let Some(obj) = item.as_object_mut() {
                    obj.insert("is_error".to_string(), Value::Bool(true));
                }
                tool_results.push(item);
            } else {
                tool_results.push(json!({
                    "role": "tool",
                    "tool_call_id": call.id,
                    "content": content,
                }));
            }
        }
        if anthropic {
            messages.push(json!({ "role": "user", "content": tool_results }));
        } else {
            messages.extend(tool_results);
        }
    }

    if cancel.is_cancelled() {
        return Err(StreamError::Cancelled);
    }
    if !has_reply {
        return Err(fail("returned no reply text".to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GatewayConfig;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn test_ctx(root: &Path, db: Option<DbHandle>, allowed_repos: Option<Vec<PathBuf>>) -> GatewayToolContext {
        let bot_dir = root.join("bot");
        fs::create_dir_all(&bot_dir).unwrap();
        GatewayToolContext {
            bot_id: "main".to_string(),
            bot_dir: bot_dir.clone(),
            bot_descriptor: BotDescriptor {
                bot_id: "main".to_string(),
                bot_dir,
                name: "Main".to_string(),
                description: String::new(),
                home: root.to_path_buf(),
                allowed_repos,
                allowed_tools: None,
                can_delegate_to: Vec::new(),
                model: Default::default(),
                gateway: GatewayConfig::default(),
            },
            cwd: root.to_path_buf(),
            home_dir: root.join("home"),
            secrets: vec!["top-secret-xyz".to_string()],
            db,
            memory_dir: Some(root.join("memory")),
            repositories: None,
        }
    }

    fn test_request(text: &str) -> ModelStreamRequest {
        ModelStreamRequest {
            chat_id: "default".to_string(),
            turn_id: "t1".to_string(),
            turn_kind: "user".to_string(),
            frozen_prefix: "You are helpful.".to_string(),
            frozen_prefix_hash: "h".to_string(),
            dynamic_context: String::new(),
            history: Vec::new(),
            history_turn_ids: Vec::new(),
            previous_turn_id: None,
            user_text: text.to_string(),
            effort: Some("low".to_string()),
        }
    }

    async fn spawn_mock_http(responses: Vec<(u16, &'static str, String)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            for (status, content_type, body) in responses {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let _ = sock.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn openai_content_splitter_respects_markdown_fences_and_inline_code() {
        let mut s = OpenAiContentSplitter::new();
        let mut out = s.push("<thi", false);
        out.extend(s.push("nk>plan</think>hi `<think>`\n```\n<think>\n```\n", true));
        assert_eq!(out[0], (true, "plan".to_string()));
        let combined: String = out
            .iter()
            .filter(|(t, _)| !*t)
            .map(|(_, s)| s.as_str())
            .collect();
        assert!(combined.contains("hi `<think>`"));
        assert!(combined.contains("```\n<think>\n```"));
    }

    #[test]
    fn gateway_tools_enforce_allowed_roots_and_private_settings_block() {
        let root = std::env::temp_dir().join(format!("herdr-gw-roots-{}", Uuid::new_v4()));
        let allowed = root.join("allowed");
        let outside = root.join("outside.txt");
        let private = root.join("home/.claude/settings.json");
        fs::create_dir_all(&allowed).unwrap();
        fs::create_dir_all(private.parent().unwrap()).unwrap();
        fs::write(allowed.join("ok.txt"), "hello\nworld\n").unwrap();
        fs::write(&outside, "secret").unwrap();
        fs::write(&private, "{}").unwrap();

        let ctx = test_ctx(&allowed, None, Some(vec![allowed.clone()]));
        assert!(resolve_tool_path(&outside.display().to_string(), &ctx).is_err());
        let mut unrestricted = ctx.clone();
        unrestricted.bot_descriptor.allowed_repos = None;
        unrestricted.home_dir = root.join("home");
        assert!(read_lines_tool(&private, &unrestricted.home_dir, 1, 10).is_err());
        assert_eq!(
            read_lines_tool(&allowed.join("ok.txt"), &unrestricted.home_dir, 2, 1).unwrap(),
            "world\n"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn anthropic_gateway_sse_streams_thinking_tool_call_and_final_reply() {
        let root = std::env::temp_dir().join(format!("herdr-gw-anth-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("note.txt"), "rust-ok\n").unwrap();
        let sse1 = [
            "event: message_start",
            r#"data: {"type":"message_start","message":{"model":"claude-test"}}"#,
            "",
            "event: content_block_start",
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}"#,
            "",
            "event: content_block_delta",
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hm"}}"#,
            "",
            "event: content_block_delta",
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig1"}}"#,
            "",
            "event: content_block_start",
            r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_1","name":"read_file","input":{}}}"#,
            "",
            "event: content_block_delta",
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"note.txt\"}"}}"#,
            "",
            "event: message_stop",
            r#"data: {"type":"message_stop"}"#,
            "",
        ]
        .join("\n");
        let sse2 = [
            "event: content_block_delta",
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Found rust-ok"}}"#,
            "",
            "event: message_stop",
            r#"data: {"type":"message_stop"}"#,
            "",
        ]
        .join("\n");
        let base_url = spawn_mock_http(vec![
            (200, "text/event-stream", sse1),
            (200, "text/event-stream", sse2),
        ])
        .await;
        let cfg = ResolvedGatewayConfig {
            format: "anthropic".to_string(),
            base_url,
            api_key: "sk-ant-test".to_string(),
            auth_header: Some("x-api-key".to_string()),
            proxy: None,
            model: "claude-test".to_string(),
            models: vec!["claude-test".to_string()],
            max_tool_steps: 4,
            effort_mode: "anthropic_thinking".to_string(),
        };
        let ctx = test_ctx(&root, None, None);
        let mut chunks = Vec::new();
        stream_gateway_turn(
            &cfg,
            &ctx,
            &test_request("read note"),
            "",
            "low",
            &CancelToken::new(),
            |c| chunks.push(c),
        )
        .await
        .unwrap();

        assert!(chunks.iter().any(|c| matches!(c, ModelStreamChunk::ThinkingDelta { text, .. } if text == "hm")));
        assert!(chunks.iter().any(|c| matches!(c, ModelStreamChunk::ToolEvent(e) if e.tool == "read_file" && e.state == "done")));
        assert!(chunks.iter().any(|c| matches!(c, ModelStreamChunk::Delta { text } if text == "Found rust-ok")));
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn openai_gateway_sse_splits_think_tags_and_executes_memory_tools() {
        let root = std::env::temp_dir().join(format!("herdr-gw-oai-{}", Uuid::new_v4()));
        let db = DbHandle::open_in_memory().unwrap();
        let sse1 = [
            r#"data: {"model":"gpt-test","choices":[{"delta":{"content":"<think>check</think>","tool_calls":[{"index":0,"id":"tc_1","function":{"name":"record_lesson","arguments":"{\"title\":\"Build fix\",\"goal\":\"Fix\",\"summary_md\":\"Use offline\"}"}}]}}]}"#,
            "data: [DONE]",
            "",
        ]
        .join("\n");
        let sse2 = [
            r#"data: {"choices":[{"delta":{"content":"Saved lesson."}}]}"#,
            "data: [DONE]",
            "",
        ]
        .join("\n");
        let base_url = spawn_mock_http(vec![
            (200, "text/event-stream", sse1),
            (200, "text/event-stream", sse2),
        ])
        .await;
        let cfg = ResolvedGatewayConfig {
            format: "openai".to_string(),
            base_url,
            api_key: "sk-oai-test".to_string(),
            auth_header: None,
            proxy: None,
            model: "gpt-test".to_string(),
            models: vec!["gpt-test".to_string()],
            max_tool_steps: 4,
            effort_mode: "auto".to_string(),
        };
        let ctx = test_ctx(&root, Some(db.clone()), None);
        let mut chunks = Vec::new();
        stream_gateway_turn(
            &cfg,
            &ctx,
            &test_request("save"),
            "",
            "medium",
            &CancelToken::new(),
            |c| chunks.push(c),
        )
        .await
        .unwrap();

        assert!(chunks.iter().any(|c| matches!(c, ModelStreamChunk::ThinkingDelta { text, .. } if text == "check")));
        assert!(chunks.iter().any(|c| matches!(c, ModelStreamChunk::ToolEvent(e) if e.tool == "record_lesson" && e.state == "done")));
        assert!(chunks.iter().any(|c| matches!(c, ModelStreamChunk::Delta { text } if text == "Saved lesson.")));
        let count: i64 = db
            .with_conn(|c| Ok(c.query_row("SELECT COUNT(*) FROM episodes", [], |r| r.get(0)).unwrap()))
            .unwrap();
        assert_eq!(count, 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn gateway_rejects_redirects_and_redacts_secrets_in_errors() {
        let root = std::env::temp_dir().join(format!("herdr-gw-err-{}", Uuid::new_v4()));
        let base_url = spawn_mock_http(vec![
            (302, "text/plain", String::new()),
            (500, "text/plain", "leaked sk-secret-999 and top-secret-xyz".to_string()),
        ])
        .await;
        let cfg = ResolvedGatewayConfig {
            format: "openai".to_string(),
            base_url,
            api_key: "sk-secret-999".to_string(),
            auth_header: None,
            proxy: None,
            model: "m".to_string(),
            models: vec!["m".to_string()],
            max_tool_steps: 2,
            effort_mode: "off".to_string(),
        };
        let ctx = test_ctx(&root, None, None);

        let r1 = stream_gateway_turn(&cfg, &ctx, &test_request("hi"), "", "", &CancelToken::new(), |_| {})
            .await
            .unwrap_err()
            .to_string();
        assert!(r1.contains("redirect"));

        let r2 = stream_gateway_turn(&cfg, &ctx, &test_request("hi"), "", "", &CancelToken::new(), |_| {})
            .await
            .unwrap_err()
            .to_string();
        assert!(!r2.contains("sk-secret-999"));
        assert!(!r2.contains("top-secret-xyz"));
        assert!(r2.contains("[REDACTED]"));
        let _ = fs::remove_dir_all(&root);
    }
}
