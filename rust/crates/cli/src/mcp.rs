use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use herdr_bot_core::{
    BotDescriptor, CoreError, DbHandle, EpisodeInput, MemoryAccess, MemorySearchOptions,
    RepositoryScope, collect_runtime_secrets, describe_bot, distill_episode,
    ensure_private_directory, episode_scope_record, find_bot_directory, is_valid_bot_id,
    load_bot_config, now_ms, redact_text, repository_slug, sanitize_repo_slug, search_memory_in,
    try_canonical_repo_id,
};
use herdr_bot_protocol::{
    RunCancelRequest, WorkerDispatchRequest, default_config_dir, default_state_dir,
};
use herdr_bot_worker::control_plane::{
    BoardItemKind, BoardItemStatus, BoardUpsertRequest, OrchestrationOrigin, WorkerDispatchInput,
    WorkerStatusQuery,
};
use herdr_bot_worker::dispatcher::DispatcherOptions;
use herdr_bot_worker::run_store::{RunDispatchRequest, RunStoreOptions, WorkerTarget};
use herdr_bot_worker::{CliHcClient, RunStore, WorkerControlPlane, WorkerDispatcher};
use rusqlite::{OptionalExtension, params};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use uuid::Uuid;

use crate::flags::env_map;

const PROTOCOL_VERSION: &str = "2024-11-05";
const MAX_MCP_FRAME_BYTES: usize = 16 * 1024 * 1024;
const DISPATCH_TOOLS: &[&str] = &["run_dispatch", "worker_dispatch", "bot_delegate"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FramingMode {
    Ndjson,
    ContentLength,
}

#[derive(Debug, Clone)]
pub struct BotContext {
    pub bot_id: String,
    pub chat_id: String,
    pub turn_id: Option<String>,
    pub turn_kind: String,
}

#[derive(Debug, Clone)]
pub struct TrustScope {
    pub bot_id: String,
    pub trusted_chat_id: Option<String>,
    pub descriptor: Option<BotDescriptor>,
}

pub struct McpServer {
    db: DbHandle,
    memory_dir: PathBuf,
    secrets: Vec<String>,
    repositories: RepositoryScope,
    controls: WorkerControlPlane,
    trust: Option<TrustScope>,
    host_id: String,
}

fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "memory_search",
            "description": "Search cross-agent verified episodes and pitfalls via FTS5, plus USER.md preferences.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query (supports CJK, error codes, and keywords)." },
                    "repo_slug": { "type": "string", "description": "Optional repository slug to boost ranking." },
                    "canonical_repo_id": { "type": "string", "description": "Limit to this authorized repository ID." },
                    "cwd": { "type": "string", "description": "Limit to the authorized repository containing this directory." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 10 }
                },
                "required": ["query"]
            }
        }),
        json!({
            "name": "repo_pitfalls",
            "description": "Retrieve known pitfalls, user corrections, knowledge/<repo>.md summary, and USER.md guidelines for a repository.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repo_slug": { "type": "string", "description": "Target repository slug." },
                    "canonical_repo_id": { "type": "string", "description": "Canonical ID of an authorized repository." },
                    "cwd": { "type": "string", "description": "Working directory path used to infer repo_slug if omitted." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 20 }
                }
            }
        }),
        json!({
            "name": "record_lesson",
            "description": "Redact secrets and persist a verified engineering lesson/pitfall into SQLite FTS5 and memory Git repository.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "goal": { "type": "string" },
                    "summary_md": { "type": "string" },
                    "pitfalls_md": { "type": "string" },
                    "verified_level": { "type": "string", "enum": ["verified", "pitfall", "unverified"], "default": "verified" },
                    "repo_slug": { "type": "string" },
                    "user_corrections": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["title", "goal", "summary_md"]
            }
        }),
        json!({
            "name": "board_upsert_item",
            "description": "Create or update an item on the user's Herdr Board. Pass the current chat_id to receive actions in this thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "item_id": { "type": "string" },
                    "chat_id": { "type": "string" },
                    "kind": { "type": "string", "enum": ["task", "approval", "promotion_gate"] },
                    "status": { "type": "string", "enum": ["working", "waiting", "needs_you", "done", "canceled"] },
                    "title": { "type": "string" },
                    "summary": { "type": "string" },
                    "choices": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["kind", "status", "title"]
            }
        }),
        json!({
            "name": "worker_dispatch",
            "description": "Dispatch a sandboxed coding worker in a linked worktree and create a Board item for the task.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "chat_id": { "type": "string", "default": "default" },
                    "repo_path": { "type": "string", "description": "Absolute path to the target Git repository." },
                    "task_spec": { "type": "string", "description": "Task, scope, and acceptance criteria." },
                    "agent": { "type": "string", "enum": ["codex", "claude", "claude-carbon", "agy", "gemini"], "default": "codex" },
                    "title": { "type": "string" },
                    "external_id": { "type": "string", "description": "Stable task identifier to prevent multiple active dispatches for the same task." }
                },
                "required": ["repo_path", "task_spec"]
            }
        }),
        json!({
            "name": "worker_status",
            "description": "List active and recent workers and their replies, optionally filtered by work_id or chat_id.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "work_id": { "type": "string" },
                    "chat_id": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
                }
            }
        }),
        json!({
            "name": "worker_stop",
            "description": "Stop a worker that the user has not kept, without removing its worktree.",
            "inputSchema": {
                "type": "object",
                "properties": { "work_id": { "type": "string" } },
                "required": ["work_id"]
            }
        }),
        json!({
            "name": "run_dispatch",
            "description": "Dispatch one or more parallel sandboxed workers under a tracked orchestration run.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "objective": { "type": "string" },
                    "dispatches": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "properties": {
                                "target_kind": { "type": "string", "enum": ["worker"], "default": "worker" },
                                "target_agent": { "type": "string", "enum": ["codex", "claude", "claude-carbon", "agy", "gemini"], "default": "codex" },
                                "repo_path": { "type": "string" },
                                "title": { "type": "string" },
                                "task_spec": { "type": "string" }
                            },
                            "required": ["repo_path", "title", "task_spec"]
                        }
                    }
                },
                "required": ["objective", "dispatches"]
            }
        }),
        json!({
            "name": "run_status",
            "description": "Inspect orchestration runs, dispatches, and open worker questions for this bot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "run_id": { "type": "string" },
                    "status": { "type": "string", "enum": ["running", "waiting_input", "summarizing", "completed", "failed", "canceled"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
                }
            }
        }),
        json!({
            "name": "run_cancel",
            "description": "Cancel an orchestration run while preserving human-kept workers.",
            "inputSchema": {
                "type": "object",
                "properties": { "run_id": { "type": "string" } },
                "required": ["run_id"]
            }
        }),
    ]
}

fn format_iso_date(ms: u64) -> String {
    let secs = (ms / 1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: `gmtime_r` writes into our stack-allocated `tm`.
    let ptr = unsafe { libc::gmtime_r(&secs, &mut tm) };
    if ptr.is_null() {
        return "1970-01-01".to_string();
    }
    format!(
        "{:04}-{:02}-{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday
    )
}

fn hostname_string() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: `gethostname` writes a NUL-terminated string up to `buf.len()`.
    if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
        let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        if let Ok(s) = std::str::from_utf8(&buf[..len]) {
            if !s.trim().is_empty() {
                return s.trim().to_string();
            }
        }
    }
    "localhost".to_string()
}

fn real_path_within(path: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    let target = fs::canonicalize(path).ok()?;
    for root in roots {
        if let Ok(parent) = fs::canonicalize(root) {
            if parent.is_dir() && target.starts_with(&parent) {
                return Some(target);
            }
        }
    }
    None
}

fn allowed_repo_path(path: Option<&str>, roots: Option<&[PathBuf]>) -> bool {
    let Some(raw) = path else {
        return false;
    };
    if raw.is_empty() || raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    let p = Path::new(raw);
    if !p.is_absolute() {
        return false;
    }
    match roots {
        None => p.is_dir(),
        Some(allowed) => real_path_within(p, allowed).is_some_and(|resolved| resolved.is_dir()),
    }
}

fn permits_target(trust: &TrustScope, tool: &str, args: &Map<String, Value>) -> bool {
    let roots_vec: Option<Vec<PathBuf>> = match trust
        .descriptor
        .as_ref()
        .and_then(|d| d.allowed_repos.as_ref())
    {
        Some(r) => Some(r.clone()),
        None if trust.bot_id == "main" => None,
        None => Some(Vec::new()),
    };
    let roots = roots_vec.as_deref();
    match tool {
        "worker_dispatch" => allowed_repo_path(args.get("repo_path").and_then(Value::as_str), roots),
        "run_dispatch" => {
            let Some(dispatches) = args.get("dispatches").and_then(Value::as_array) else {
                return false;
            };
            !dispatches.is_empty()
                && dispatches.iter().all(|item| {
                    item.as_object().is_some_and(|d| {
                        allowed_repo_path(d.get("repo_path").and_then(Value::as_str), roots)
                    })
                })
        }
        _ => match args.get("repo_path") {
            None | Some(Value::Null) => true,
            Some(v) => allowed_repo_path(v.as_str(), roots),
        },
    }
}

fn read_memory_markdown(memory_dir: &Path, rel_path: &str, secrets: &[String]) -> String {
    let full = memory_dir.join(rel_path);
    match fs::read_to_string(full) {
        Ok(text) => redact_text(&text, secrets),
        Err(_) => String::new(),
    }
}

fn repo_knowledge_rel_path(canonical_repo_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash = format!("{:x}", Sha256::digest(canonical_repo_id.as_bytes()));
    format!("knowledge/repo-{}.md", &hash[..16])
}

struct ResolvedRepo {
    slug: Option<String>,
    canonical: Option<String>,
    denied: bool,
}

impl McpServer {
    pub fn new(
        db: DbHandle,
        memory_dir: PathBuf,
        secrets: Vec<String>,
        repositories: RepositoryScope,
        controls: WorkerControlPlane,
        trust: Option<TrustScope>,
    ) -> Self {
        Self {
            db,
            memory_dir,
            secrets,
            repositories,
            controls,
            trust,
            host_id: hostname_string(),
        }
    }

    fn clean(&self, text: &str) -> String {
        redact_text(text, &self.secrets)
    }

    fn bot_id(&self) -> &str {
        self.trust
            .as_ref()
            .map(|t| t.bot_id.as_str())
            .unwrap_or("main")
    }

    fn visible_tools(&self) -> Vec<Value> {
        let all = tool_definitions();
        if let Some(allowed) = self
            .trust
            .as_ref()
            .and_then(|t| t.descriptor.as_ref())
            .and_then(|d| d.allowed_tools.as_ref())
        {
            all.into_iter()
                .filter(|tool| {
                    tool.get("name")
                        .and_then(Value::as_str)
                        .is_some_and(|name| allowed.iter().any(|a| a == name))
                })
                .collect()
        } else {
            all
        }
    }

    fn resolve_context(
        &self,
        trust: &TrustScope,
        raw_args: &Map<String, Value>,
    ) -> Result<BotContext, String> {
        let candidate_chat_id = trust
            .trusted_chat_id
            .clone()
            .or_else(|| {
                raw_args
                    .get("chat_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| {
                if trust.bot_id == "main" {
                    "default".to_string()
                } else {
                    format!("{}:home", trust.bot_id)
                }
            });

        self.db
            .with_conn(|conn| {
                let owner: Option<String> = conn
                    .query_row(
                        "SELECT bot_id FROM chats WHERE chat_id = ?1",
                        [&candidate_chat_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| CoreError::Internal(e.to_string()))?;
                if let Some(ref owner_bot) = owner {
                    if owner_bot != &trust.bot_id {
                        return Ok(Err(format!(
                            "Permission denied: chat {candidate_chat_id} does not belong to bot {}",
                            trust.bot_id
                        )));
                    }
                    let turn: Option<(String, String)> = conn
                        .query_row(
                            "SELECT turn_id, turn_kind FROM chat_turns
                             WHERE chat_id = ?1 AND status = 'running'
                             ORDER BY (turn_kind = 'run_summary') DESC, rowid DESC LIMIT 1",
                            [&candidate_chat_id],
                            |row| Ok((row.get(0)?, row.get(1)?)),
                        )
                        .optional()
                        .map_err(|e| CoreError::Internal(e.to_string()))?;
                    return Ok(Ok(BotContext {
                        bot_id: trust.bot_id.clone(),
                        chat_id: candidate_chat_id.clone(),
                        turn_id: turn.as_ref().map(|(id, _)| id.clone()),
                        turn_kind: turn
                            .map(|(_, kind)| kind)
                            .unwrap_or_else(|| "user".to_string()),
                    }));
                }
                Ok(Ok(BotContext {
                    bot_id: trust.bot_id.clone(),
                    chat_id: candidate_chat_id.clone(),
                    turn_id: None,
                    turn_kind: "user".to_string(),
                }))
            })
            .map_err(|e| e.to_string())?
    }

    fn authorize(
        &self,
        trust: &TrustScope,
        ctx: &BotContext,
        tool: &str,
        args: &Map<String, Value>,
    ) -> bool {
        if ctx.bot_id != trust.bot_id {
            return false;
        }
        if tool == "board_upsert_item"
            && args.get("kind").and_then(Value::as_str) == Some("skill_proposal")
        {
            return false;
        }
        let allowed_tools = trust
            .descriptor
            .as_ref()
            .and_then(|d| d.allowed_tools.as_ref());
        match allowed_tools {
            Some(list) if !list.iter().any(|t| t == tool) => return false,
            None if trust.bot_id != "main" => return false,
            _ => {}
        }
        if DISPATCH_TOOLS.contains(&tool) {
            if ctx.turn_kind == "run_summary" {
                return false;
            }
            let summary_running = self
                .db
                .with_conn(|conn| {
                    let found: Option<i64> = conn
                        .query_row(
                            "SELECT 1 FROM chat_turns WHERE chat_id = ?1 AND turn_kind = 'run_summary' AND status = 'running' LIMIT 1",
                            [&ctx.chat_id],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(|e| CoreError::Internal(e.to_string()))?;
                    Ok(found.is_some())
                })
                .unwrap_or(true);
            if summary_running {
                return false;
            }
        }
        if !permits_target(trust, tool, args) {
            return false;
        }
        self.owns_tool_resource(&ctx.chat_id, tool, args)
    }

    fn owns_tool_resource(&self, chat_id: &str, tool: &str, args: &Map<String, Value>) -> bool {
        if tool == "board_upsert_item" {
            if let Some(item_id) = args.get("item_id").and_then(Value::as_str) {
                return self
                    .db
                    .with_conn(|conn| {
                        let row: Option<(Option<String>, String)> = conn
                            .query_row(
                                "SELECT chat_id, kind FROM bot_items WHERE item_id = ?1",
                                [item_id],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .optional()
                            .map_err(|e| CoreError::Internal(e.to_string()))?;
                        Ok(match row {
                            None => true,
                            Some((owner_chat, kind)) => {
                                owner_chat.as_deref() == Some(chat_id) && kind != "skill_proposal"
                            }
                        })
                    })
                    .unwrap_or(false);
            }
        }
        if tool == "worker_stop" {
            if let Some(work_id) = args.get("work_id").and_then(Value::as_str) {
                return self
                    .db
                    .with_conn(|conn| {
                        let found: Option<i64> = conn
                            .query_row(
                                "SELECT 1 FROM bot_work w
                                 LEFT JOIN bot_worker_attempts a USING(work_id)
                                 LEFT JOIN bot_items i ON i.item_id = w.work_id
                                 WHERE w.work_id = ?1 AND COALESCE(a.chat_id, i.chat_id) = ?2",
                                params![work_id, chat_id],
                                |r| r.get(0),
                            )
                            .optional()
                            .map_err(|e| CoreError::Internal(e.to_string()))?;
                        Ok(found.is_some())
                    })
                    .unwrap_or(false);
            }
        }
        true
    }

    fn resolve_repo(&self, args: &Map<String, Value>) -> ResolvedRepo {
        let explicit_canonical = args
            .get("canonical_repo_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let cwd = args
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let slug_arg = args
            .get("repo_slug")
            .and_then(Value::as_str)
            .and_then(sanitize_repo_slug);

        if let Some(cid) = explicit_canonical {
            let permitted = self.repositories.permits(cid);
            return ResolvedRepo {
                slug: slug_arg,
                canonical: permitted.then(|| cid.to_string()),
                denied: !permitted,
            };
        }
        if let Some(dir) = cwd {
            let path = Path::new(dir);
            let inferred_slug = slug_arg.or_else(|| {
                let s = repository_slug(path);
                (!s.is_empty()).then_some(s)
            });
            let canonical = try_canonical_repo_id(path);
            let denied = canonical
                .as_deref()
                .map(|c| !self.repositories.permits(c))
                .unwrap_or(self.repositories.ids.is_some());
            return ResolvedRepo {
                slug: inferred_slug,
                canonical: (!denied).then_some(canonical).flatten(),
                denied,
            };
        }
        let canonical = self.repositories.resolve(slug_arg.as_deref());
        let denied = slug_arg.is_some() && self.repositories.ids.is_some() && canonical.is_none();
        ResolvedRepo {
            slug: slug_arg,
            canonical,
            denied,
        }
    }

    fn memory_access(&self) -> MemoryAccess<'_> {
        MemoryAccess {
            bot_id: self.bot_id(),
            allowed_repo_ids: self.repositories.ids.as_deref(),
        }
    }

    fn tool_memory_search(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let query = args
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "query is required".to_string())?;
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(10)
            .clamp(1, 50) as usize;
        let repo = self.resolve_repo(args);
        let only_repo = args.get("cwd").is_some() || args.get("canonical_repo_id").is_some();

        let hits = if repo.denied {
            Vec::new()
        } else {
            let access = self.memory_access();
            self.db
                .with_conn(|conn| {
                    search_memory_in(
                        conn,
                        &MemorySearchOptions {
                            query,
                            repo_slug: repo.slug.as_deref(),
                            canonical_repo_id: repo.canonical.as_deref(),
                            limit,
                            only_repo,
                            pitfalls_only: false,
                        },
                        &access,
                        &self.secrets,
                    )
                })
                .map_err(|e| e.to_string())?
        };

        let episodes: Vec<Value> = hits
            .into_iter()
            .map(|h| {
                json!({
                    "episode_id": h.episode_id,
                    "title": self.clean(&h.title),
                    "repo_slug": h.repo_slug.as_deref().map(|s| self.clean(s)),
                    "verified_level": h.verified_level,
                    "summary_md": self.clean(&h.summary_md),
                    "pitfalls_md": h.pitfalls_md.as_deref().map(|s| self.clean(s)),
                    "md_path": self.clean(&h.md_path),
                    "verified_at": format_iso_date(h.created_at),
                    "created_at": h.created_at,
                    "score": h.score,
                })
            })
            .collect();
        let user_preferences = read_memory_markdown(&self.memory_dir, "USER.md", &self.secrets);
        Ok(json!({
            "episodes": episodes,
            "user_preferences": user_preferences,
        }))
    }

    fn tool_repo_pitfalls(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(20)
            .clamp(1, 50) as usize;
        let repo = self.resolve_repo(args);
        let hits = if repo.denied {
            Vec::new()
        } else {
            let access = self.memory_access();
            self.db
                .with_conn(|conn| {
                    search_memory_in(
                        conn,
                        &MemorySearchOptions {
                            query: "",
                            repo_slug: repo.slug.as_deref(),
                            canonical_repo_id: repo.canonical.as_deref(),
                            limit,
                            only_repo: true,
                            pitfalls_only: true,
                        },
                        &access,
                        &self.secrets,
                    )
                })
                .map_err(|e| e.to_string())?
        };

        let mut all_corrections: Vec<String> = Vec::new();
        let mut pitfalls: Vec<Value> = Vec::new();
        for h in hits {
            let corrections: Vec<String> = h
                .user_corrections
                .iter()
                .map(|c| self.clean(c))
                .collect();
            for c in &corrections {
                if !all_corrections.contains(c) {
                    all_corrections.push(c.clone());
                }
            }
            pitfalls.push(json!({
                "episode_id": h.episode_id,
                "title": self.clean(&h.title),
                "repo_slug": h.repo_slug.as_deref().map(|s| self.clean(s)),
                "verified_level": h.verified_level,
                "pitfalls_md": h.pitfalls_md.as_deref().map(|s| self.clean(s)),
                "summary_md": self.clean(&h.summary_md),
                "user_corrections": corrections,
                "md_path": self.clean(&h.md_path),
                "verified_at": format_iso_date(h.created_at),
            }));
        }

        let knowledge_md = if repo.denied {
            String::new()
        } else if let Some(ref cid) = repo.canonical {
            read_memory_markdown(&self.memory_dir, &repo_knowledge_rel_path(cid), &self.secrets)
        } else if self.bot_id() == "main" {
            repo.slug
                .as_deref()
                .map(|s| read_memory_markdown(&self.memory_dir, &format!("knowledge/{s}.md"), &self.secrets))
                .unwrap_or_default()
        } else {
            String::new()
        };
        let user_preferences = read_memory_markdown(&self.memory_dir, "USER.md", &self.secrets);
        Ok(json!({
            "repo_slug": repo.slug.as_deref().map(|s| self.clean(s)),
            "pitfalls": pitfalls,
            "user_corrections": all_corrections,
            "knowledge_md": knowledge_md,
            "user_preferences": user_preferences,
        }))
    }

    fn tool_record_lesson(&self, args: &Map<String, Value>) -> Result<Value, String> {
        let repo = self.resolve_repo(args);
        if repo.denied {
            return Err("Repository is outside allowed bot scope".into());
        }
        let title = args
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "title is required".to_string())?;
        let goal = args
            .get("goal")
            .and_then(Value::as_str)
            .ok_or_else(|| "goal is required".to_string())?;
        let summary_md = args
            .get("summary_md")
            .and_then(Value::as_str)
            .ok_or_else(|| "summary_md is required".to_string())?;
        let pitfalls_md = args
            .get("pitfalls_md")
            .and_then(Value::as_str)
            .map(|s| self.clean(s));
        let verified_level = args
            .get("verified_level")
            .and_then(Value::as_str)
            .unwrap_or("verified");
        if !matches!(verified_level, "verified" | "pitfall" | "unverified") {
            return Err("Invalid verified_level".into());
        }
        let user_corrections: Vec<String> = args
            .get("user_corrections")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| self.clean(s))
                    .collect()
            })
            .unwrap_or_default();
        let episode_id = args
            .get("episode_id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("lesson-{}", &Uuid::new_v4().simple().to_string()[..16]));

        let row = distill_episode(
            &self.db,
            &self.memory_dir,
            &self.secrets,
            EpisodeInput {
                episode_id,
                host_id: self.host_id.clone(),
                space_id: None,
                repo_slug: repo.slug,
                harness: "shell".into(),
                title: self.clean(title),
                goal: self.clean(goal),
                summary_md: self.clean(summary_md),
                pitfalls_md,
                verified_level: verified_level.to_string(),
                user_corrections,
                git_commits: vec![episode_scope_record(
                    self.bot_id(),
                    "bot_private",
                    repo.canonical.as_deref(),
                    "lesson",
                )],
                created_at: now_ms(),
            },
        )
        .map_err(|e| e.to_string())?;

        Ok(json!({
            "episode_id": row.episode_id,
            "title": row.title,
            "repo_slug": row.repo_slug,
            "verified_level": row.verified_level,
            "md_path": row.md_path,
            "verified_at": format_iso_date(row.created_at),
        }))
    }

    async fn call_tool(
        &self,
        name: &str,
        raw_args: Map<String, Value>,
        ctx: Option<&BotContext>,
    ) -> Result<Value, String> {
        let mut effective = raw_args;
        if let Some(c) = ctx {
            effective.insert("chat_id".into(), json!(c.chat_id));
            effective.insert("bot_id".into(), json!(c.bot_id));
            if let Some(ref tid) = c.turn_id {
                effective.insert("turn_id".into(), json!(tid));
            }
        }
        let origin = ctx.map(|c| OrchestrationOrigin {
            chat_id: &c.chat_id,
            bot_id: Some(&c.bot_id),
            turn_id: c.turn_id.as_deref(),
            turn_kind: Some(&c.turn_kind),
        });

        match name {
            "memory_search" => self.tool_memory_search(&effective),
            "repo_pitfalls" => self.tool_repo_pitfalls(&effective),
            "record_lesson" => self.tool_record_lesson(&effective),
            "board_upsert_item" => {
                let kind_str = effective
                    .get("kind")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "kind is required".to_string())?;
                let kind = match kind_str {
                    "task" => BoardItemKind::Task,
                    "approval" => BoardItemKind::Approval,
                    "promotion_gate" => BoardItemKind::PromotionGate,
                    _ => return Err(format!("Invalid kind: {kind_str}")),
                };
                let status_str = effective
                    .get("status")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "status is required".to_string())?;
                let status = match status_str {
                    "working" => BoardItemStatus::Working,
                    "waiting" => BoardItemStatus::Waiting,
                    "needs_you" => BoardItemStatus::NeedsYou,
                    "done" => BoardItemStatus::Done,
                    "canceled" => BoardItemStatus::Canceled,
                    _ => return Err(format!("Invalid status: {status_str}")),
                };
                let title = effective
                    .get("title")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "title is required".to_string())?
                    .to_string();
                let choices = effective.get("choices").and_then(Value::as_array).map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                });
                let resp = self
                    .controls
                    .board_upsert(BoardUpsertRequest {
                        item_id: effective.get("item_id").and_then(Value::as_str).map(str::to_string),
                        chat_id: effective.get("chat_id").and_then(Value::as_str).map(str::to_string),
                        kind,
                        status,
                        title,
                        summary: effective.get("summary").and_then(Value::as_str).map(str::to_string),
                        choices,
                    })
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(resp).map_err(|e| e.to_string())
            }
            "worker_status" => {
                let query = WorkerStatusQuery {
                    work_id: effective.get("work_id").and_then(Value::as_str).map(str::to_string),
                    chat_id: effective.get("chat_id").and_then(Value::as_str).map(str::to_string),
                    limit: effective
                        .get("limit")
                        .and_then(Value::as_u64)
                        .unwrap_or(20)
                        .clamp(1, 100) as usize,
                };
                let resp = self.controls.worker_status(&query).map_err(|e| e.to_string())?;
                serde_json::to_value(resp).map_err(|e| e.to_string())
            }
            "worker_dispatch" => {
                let repo_path = effective
                    .get("repo_path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "repo_path is required".to_string())?
                    .to_string();
                let task_spec = effective
                    .get("task_spec")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "task_spec is required".to_string())?
                    .to_string();
                let resp = self
                    .controls
                    .dispatch_worker(
                        WorkerDispatchInput {
                            request: WorkerDispatchRequest {
                                chat_id: effective
                                    .get("chat_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("default")
                                    .to_string(),
                                repo_path,
                                task_spec,
                                agent: effective.get("agent").and_then(Value::as_str).map(str::to_string),
                                title: effective.get("title").and_then(Value::as_str).map(str::to_string),
                            },
                            external_id: effective
                                .get("external_id")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            space_id: effective
                                .get("space_id")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        },
                        origin,
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(resp).map_err(|e| e.to_string())
            }
            "worker_stop" => {
                let work_id = effective
                    .get("work_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "work_id is required".to_string())?;
                let resp = self
                    .controls
                    .stop_worker(work_id)
                    .await
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(resp).map_err(|e| e.to_string())
            }
            "run_dispatch" => {
                let objective = effective
                    .get("objective")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "objective is required".to_string())?
                    .to_string();
                let raw_dispatches = effective
                    .get("dispatches")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "dispatches array is required".to_string())?;
                let mut dispatches = Vec::with_capacity(raw_dispatches.len());
                for item in raw_dispatches {
                    let target: WorkerTarget = serde_json::from_value(item.clone())
                        .map_err(|e| format!("Invalid dispatch entry: {e}"))?;
                    dispatches.push(target);
                }
                let origin = origin.unwrap_or(OrchestrationOrigin {
                    chat_id: effective
                        .get("chat_id")
                        .and_then(Value::as_str)
                        .unwrap_or("default"),
                    bot_id: Some(self.bot_id()),
                    turn_id: None,
                    turn_kind: Some("user"),
                });
                let view = self
                    .controls
                    .dispatch_run(&RunDispatchRequest { objective, dispatches }, origin)
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(view).map_err(|e| e.to_string())
            }
            "run_status" => {
                let bot_scope = ctx.map(|c| c.bot_id.as_str());
                if let Some(run_id) = effective.get("run_id").and_then(Value::as_str) {
                    let view = self
                        .controls
                        .run_status(run_id, bot_scope)
                        .map_err(|e| e.to_string())?;
                    return serde_json::to_value(json!({ "ok": true, "run": view }))
                        .map_err(|e| e.to_string());
                }
                let status = effective.get("status").and_then(Value::as_str);
                let limit = effective
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(20)
                    .clamp(1, 100) as usize;
                let resp = self
                    .controls
                    .list_runs(None, bot_scope, status, limit)
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(resp).map_err(|e| e.to_string())
            }
            "run_cancel" => {
                let run_id = effective
                    .get("run_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "run_id is required".to_string())?
                    .to_string();
                let bot_scope = ctx.map(|c| c.bot_id.as_str());
                let resp = self
                    .controls
                    .cancel(&RunCancelRequest::Run { run_id }, bot_scope)
                    .await
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(resp).map_err(|e| e.to_string())
            }
            _ => Err(format!("__UNKNOWN_TOOL__:{name}")),
        }
    }

    pub async fn handle_json(&self, raw_json: &str) -> Option<Value> {
        let parsed: Value = match serde_json::from_str(raw_json) {
            Ok(v) => v,
            Err(_) => {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": "Parse error" }
                }));
            }
        };
        let Some(obj) = parsed.as_object() else {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": "Invalid Request" }
            }));
        };
        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": "Invalid Request" }
            }));
        }
        let Some(method) = obj
            .get("method")
            .and_then(Value::as_str)
            .filter(|m| !m.is_empty())
        else {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": "Invalid Request" }
            }));
        };
        // Notifications have no `id` field.
        let Some(id) = obj.get("id").cloned() else {
            return None;
        };

        match method {
            "initialize" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "herdr-bot-mcp", "version": "0.1.0" }
                }
            })),
            "ping" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
            "tools/list" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": self.visible_tools() }
            })),
            "tools/call" => {
                let params = obj.get("params").and_then(Value::as_object);
                let Some(tool_name) = params
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    return Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32602, "message": "Missing tool name" }
                    }));
                };
                let raw_args = params
                    .and_then(|p| p.get("arguments"))
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();

                let ctx = if let Some(ref trust) = self.trust {
                    match self.resolve_context(trust, &raw_args) {
                        Ok(c) => {
                            let mut bound = raw_args.clone();
                            bound.insert("chat_id".into(), json!(c.chat_id));
                            bound.insert("bot_id".into(), json!(c.bot_id));
                            if let Some(ref tid) = c.turn_id {
                                bound.insert("turn_id".into(), json!(tid));
                            }
                            if !self.authorize(trust, &c, tool_name, &bound) {
                                return Some(json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "error": {
                                        "code": -32602,
                                        "message": self.clean(&format!("Permission denied for tool: {tool_name}"))
                                    }
                                }));
                            }
                            Some(c)
                        }
                        Err(msg) => {
                            return Some(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32602, "message": self.clean(&msg) }
                            }));
                        }
                    }
                } else {
                    None
                };

                match self.call_tool(tool_name, raw_args, ctx.as_ref()).await {
                    Ok(result) => {
                        let pretty = serde_json::to_string_pretty(&result).unwrap_or_default();
                        Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": pretty }],
                                "structuredContent": result,
                                "isError": false
                            }
                        }))
                    }
                    Err(err) if err.starts_with("__UNKNOWN_TOOL__:") => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32601,
                            "message": format!("Unknown tool: {}", &err["__UNKNOWN_TOOL__:".len()..])
                        }
                    })),
                    Err(err) => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32602, "message": self.clean(&err) }
                    })),
                }
            }
            _ => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            })),
        }
    }

    pub async fn serve_streams<R, W>(&self, mut reader: R, mut writer: W) -> Result<(), String>
    where
        R: AsyncRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        let mut buffer: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];

        loop {
            let n = reader
                .read(&mut chunk)
                .await
                .map_err(|e| format!("MCP stdin read error: {e}"))?;
            if n == 0 {
                break;
            }
            if buffer.len() + n > MAX_MCP_FRAME_BYTES {
                let mode = detect_framing(&buffer, &chunk[..n]);
                buffer.clear();
                write_frame(
                    &mut writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": {
                            "code": -32600,
                            "message": format!("Frame exceeds maximum size limit ({MAX_MCP_FRAME_BYTES} bytes)")
                        }
                    }),
                    mode,
                )
                .await?;
                continue;
            }
            buffer.extend_from_slice(&chunk[..n]);

            while let Some(frame) = take_next_frame(&mut buffer) {
                match frame {
                    ExtractedFrame::Message { body, mode } => {
                        if let Some(reply) = self.handle_json(&body).await {
                            write_frame(&mut writer, &reply, mode).await?;
                        }
                    }
                    ExtractedFrame::Oversize { mode } => {
                        write_frame(
                            &mut writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": Value::Null,
                                "error": {
                                    "code": -32600,
                                    "message": format!("Frame exceeds maximum size limit ({MAX_MCP_FRAME_BYTES} bytes)")
                                }
                            }),
                            mode,
                        )
                        .await?;
                    }
                }
            }
        }
        Ok(())
    }
}

enum ExtractedFrame {
    Message { body: String, mode: FramingMode },
    Oversize { mode: FramingMode },
}

fn detect_framing(buffer: &[u8], incoming: &[u8]) -> FramingMode {
    let sample = if !buffer.is_empty() { buffer } else { incoming };
    let text = String::from_utf8_lossy(&sample[..sample.len().min(64)]);
    if text.trim_start().to_ascii_lowercase().starts_with("content-length") {
        FramingMode::ContentLength
    } else {
        FramingMode::Ndjson
    }
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn take_next_frame(buffer: &mut Vec<u8>) -> Option<ExtractedFrame> {
    loop {
        let trim_start = buffer
            .iter()
            .position(|&b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
            .unwrap_or(buffer.len());
        if trim_start > 0 {
            buffer.drain(..trim_start);
        }
        if buffer.is_empty() {
            return None;
        }

        let peek = String::from_utf8_lossy(&buffer[..buffer.len().min(32)]);
        if peek.to_ascii_lowercase().starts_with("content-length") {
            let (sep_idx, sep_len) = match find_subsequence(buffer, b"\r\n\r\n") {
                Some(idx) => (idx, 4),
                None => match find_subsequence(buffer, b"\n\n") {
                    Some(idx) => (idx, 2),
                    None => return None,
                },
            };
            let header = String::from_utf8_lossy(&buffer[..sep_idx]);
            let content_len = header.lines().find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.trim().eq_ignore_ascii_case("content-length") {
                    v.trim().parse::<usize>().ok()
                } else {
                    None
                }
            });
            let Some(len) = content_len else {
                buffer.drain(..sep_idx + sep_len);
                continue;
            };
            if len > MAX_MCP_FRAME_BYTES {
                buffer.clear();
                return Some(ExtractedFrame::Oversize {
                    mode: FramingMode::ContentLength,
                });
            }
            let body_start = sep_idx + sep_len;
            if buffer.len() < body_start + len {
                return None;
            }
            let body = String::from_utf8_lossy(&buffer[body_start..body_start + len]).to_string();
            buffer.drain(..body_start + len);
            return Some(ExtractedFrame::Message {
                body,
                mode: FramingMode::ContentLength,
            });
        }

        let nl = buffer.iter().position(|&b| b == b'\n')?;
        let line = String::from_utf8_lossy(&buffer[..nl]).trim().to_string();
        buffer.drain(..=nl);
        if !line.is_empty() {
            return Some(ExtractedFrame::Message {
                body: line,
                mode: FramingMode::Ndjson,
            });
        }
    }
}

async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &Value,
    mode: FramingMode,
) -> Result<(), String> {
    let json = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    let framed = match mode {
        FramingMode::ContentLength => {
            format!("Content-Length: {}\r\n\r\n{json}", json.len())
        }
        FramingMode::Ndjson => format!("{json}\n"),
    };
    writer
        .write_all(framed.as_bytes())
        .await
        .map_err(|e| format!("MCP stdout write error: {e}"))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("MCP stdout flush error: {e}"))?;
    Ok(())
}

pub async fn run_mcp_command() -> Result<i32, String> {
    let env = env_map();
    let configured_bot_id = env
        .get("HERDR_BOT_ID")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let bot_id = configured_bot_id.as_deref().unwrap_or("main");
    if !is_valid_bot_id(bot_id) {
        return Err(format!("Invalid HERDR_BOT_ID: {bot_id}"));
    }

    let state_dir = default_state_dir();
    let config_dir = default_config_dir();
    ensure_private_directory(&state_dir).map_err(|e| e.to_string())?;

    let bot_cfg = load_bot_config(&config_dir, &state_dir, bot_id).map_err(|e| e.to_string())?;
    let secrets = collect_runtime_secrets(&bot_cfg, &env);
    let db = DbHandle::open(&bot_cfg.db_path).map_err(|e| e.to_string())?;

    let descriptor = find_bot_directory(&config_dir, bot_id)
        .and_then(|dir| describe_bot(&dir, bot_id).ok());
    let cwd = env::current_dir().unwrap_or_else(|_| bot_cfg.home.clone());
    let repositories = match &descriptor {
        Some(desc) => RepositoryScope::for_bot(&bot_cfg, desc, &cwd),
        None => RepositoryScope::new(
            if bot_id == "main" { None } else { Some(&[]) },
            &[(cwd, None)],
        ),
    };

    let run_store = RunStore::new(
        db.clone(),
        RunStoreOptions {
            secrets: secrets.clone(),
            ..Default::default()
        },
    );
    let mut dispatcher_opts = DispatcherOptions::new(state_dir);
    dispatcher_opts.config_dir = Some(config_dir);
    let dispatcher = WorkerDispatcher::new(
        run_store,
        Arc::new(CliHcClient::default()),
        dispatcher_opts,
    );
    let controls = WorkerControlPlane::new(dispatcher);

    let env_chat_id = env
        .get("HERDR_BOT_CHAT_ID")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let trust = if configured_bot_id.is_some() || env_chat_id.is_some() {
        Some(TrustScope {
            bot_id: bot_id.to_string(),
            trusted_chat_id: env_chat_id,
            descriptor,
        })
    } else {
        None
    };

    let server = McpServer::new(db, bot_cfg.memory_dir, secrets, repositories, controls, trust);
    server
        .serve_streams(tokio::io::stdin(), tokio::io::stdout())
        .await?;
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_server() -> (McpServer, PathBuf) {
        let base = env::temp_dir().join(format!("herdr-cli-mcp-{}", Uuid::new_v4()));
        let state_dir = base.join("state");
        let memory_dir = base.join("memory");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&memory_dir).unwrap();
        let db = DbHandle::open(&state_dir.join("botd.sqlite")).unwrap();
        let store = RunStore::new(db.clone(), RunStoreOptions::default());
        let dispatcher = WorkerDispatcher::new(
            store,
            Arc::new(CliHcClient::default()),
            DispatcherOptions::new(state_dir),
        );
        let controls = WorkerControlPlane::new(dispatcher);
        let server = McpServer::new(
            db,
            memory_dir,
            vec!["secret-token-xyz".into()],
            RepositoryScope::new(None, &[]),
            controls,
            None,
        );
        (server, base)
    }

    #[tokio::test]
    async fn mcp_supports_ndjson_and_content_length_framing_and_board_upsert() {
        let (server, base) = test_server();
        let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let list = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#;
        let upsert = r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"board_upsert_item","arguments":{"kind":"task","status":"working","title":"Ship Rust CLI"}}}"#;
        let framed = format!(
            "{init}\nContent-Length: {}\r\n\r\n{list}{upsert}\n",
            list.len()
        );

        let mut out = Vec::new();
        server.serve_streams(framed.as_bytes(), &mut out).await.unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"protocolVersion\":\"2024-11-05\""));
        assert!(text.contains("Content-Length: "));
        assert!(text.contains("\"board_upsert_item\""));
        assert!(text.contains("\"isError\":false"));

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn mcp_enforces_trust_scope_and_denies_cross_bot_or_skill_proposal() {
        let (mut server, base) = test_server();
        server.trust = Some(TrustScope {
            bot_id: "main".into(),
            trusted_chat_id: Some("default".into()),
            descriptor: None,
        });

        let denied = server
            .handle_json(
                r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"board_upsert_item","arguments":{"kind":"skill_proposal","status":"needs_you","title":"Sneaky"}}}"#,
            )
            .await
            .unwrap();
        assert_eq!(denied["error"]["code"], -32602);
        assert!(
            denied["error"]["message"]
                .as_str()
                .unwrap()
                .contains("Permission denied")
        );

        let _ = fs::remove_dir_all(&base);
    }
}
