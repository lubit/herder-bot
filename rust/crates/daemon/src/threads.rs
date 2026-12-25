use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, Weak};

use herdr_bot_core::{
    CoreError, CoreHandle, DbHandle, EnsureChatParams, ensure_chat_in, ensure_private_directory,
    find_executable_in_path, is_valid_bot_id, now_ms, redact_text,
};
use herdr_bot_protocol::{
    ModelSelectionPatch, ProjectEntry, ProjectsSyncRequest, ProjectsSyncResponse,
    SelectModelRequest, ThreadArchivePolicy, ThreadCloseRequest, ThreadCloseResponse,
    ThreadOpenRequest, ThreadOpenResponse, ThreadStopRequest, ThreadStopResponse,
};
use herdr_bot_worker::HcClient;
use herdr_bot_worker::hc_client::{HcCoreSession, HcTerminal};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::json;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};
use uuid::Uuid;

const BOT_LABEL: &str = "herdr.bot";
const CHAT_LABEL: &str = "herdr.bot_chat";

const INSTRUCTIONS: &str = "# Herdr Bot\n\n\
Read SOUL.md and MEMORY.md if present, and projects.md for the user's open projects.\n\n\
Use the herdr-bot MCP server to recall memories, record lessons, and update the Board.\n\n\
For delegated project work, use worker_dispatch with the project path and this thread's chat_id.\n\n\
This terminal's herdr.bot_chat label is the chat_id. Inspect it with hc get and HC_TERMINAL_ID.\n\n\
Use worker_status to inspect results and worker_stop to stop a worker that the user has not kept.\n\n\
The equivalent CLI commands are hc-bot board upsert and hc-bot worker dispatch, status, or stop.\n";

#[derive(Debug, thiserror::Error)]
pub(crate) enum ThreadError {
    #[error("{0}")]
    InvalidInput(&'static str),
    #[error("Home Chat cannot be archived")]
    CannotArchiveHomeChat,
    #[error("Chat {chat_id} belongs to bot {expected}, cannot open as {requested}")]
    BotMismatch {
        chat_id: String,
        expected: String,
        requested: String,
    },
    #[error("{0}")]
    Core(#[from] CoreError),
    #[error("{0}")]
    OperationFailed(String),
}

#[derive(Debug, Clone)]
struct ThreadSession {
    chat_id: String,
    bot_id: String,
    provider: String,
    model: String,
    effort: String,
    native_session_id: String,
    terminal_id: Option<String>,
    terminal_name: Option<String>,
    instance_id: Option<String>,
    host_id: Option<String>,
    core_session_id: Option<String>,
    status: String,
}

#[derive(Clone)]
pub(crate) struct ThreadManager {
    db: DbHandle,
    core: CoreHandle,
    hc: Arc<dyn HcClient>,
    config_dir: PathBuf,
    state_dir: PathBuf,
    env: BTreeMap<String, String>,
    secrets: Vec<String>,
    pending: Arc<StdMutex<HashMap<String, Weak<AsyncMutex<()>>>>>,
    stopping: Arc<StdMutex<HashSet<String>>>,
}

pub(crate) fn is_home_chat_id(chat_id: &str) -> bool {
    if matches!(chat_id, "default" | "main") {
        return true;
    }
    chat_id
        .strip_suffix(":home")
        .is_some_and(is_valid_bot_id)
}

fn valid_line(value: &str, max_utf16: usize) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= max_utf16
        && !value.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn valid_provider(value: &str) -> bool {
    matches!(
        value,
        "auto" | "gateway" | "claude" | "claude-carbon" | "codex" | "agy" | "gemini"
    )
}

fn valid_effort(value: &str) -> bool {
    matches!(value, "" | "low" | "medium" | "high" | "xhigh" | "max")
}

fn valid_model(value: &str) -> bool {
    value.encode_utf16().count() <= 128
        && !value.starts_with('-')
        && !value.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn sanitize_single_line(text: &str, secrets: &[String]) -> String {
    let redacted = redact_text(text, secrets);
    redacted
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect()
}

fn collapse_title(raw: &str, secrets: &[String]) -> String {
    let clean = sanitize_single_line(raw, secrets);
    clean.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn escape_markdown(text: &str, secrets: &[String]) -> String {
    let clean = sanitize_single_line(text, secrets);
    let mut out = String::with_capacity(clean.len());
    for ch in clean.chars() {
        if matches!(ch, '\\' | '`' | '<' | '>' | '[' | ']' | '*' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid file path: {}", path.display()))?;
    let tmp = parent.join(format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file"),
        Uuid::new_v4()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("create {}: {e}", tmp.display()))?;
    if let Err(err) = file
        .write_all(text.as_bytes())
        .and_then(|_| file.sync_all())
    {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write {}: {err}", tmp.display()));
    }
    drop(file);
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename {}: {err}", path.display()));
    }
    Ok(())
}

fn instance_key(terminal: &HcTerminal) -> Option<String> {
    terminal
        .instance_id
        .clone()
        .or_else(|| terminal.created_ms.map(|ms| format!("created:{ms}")))
}

fn same_core(row: &ThreadSession, core: &HcCoreSession) -> bool {
    row.host_id.as_deref() == Some(core.host_id.as_str())
        && row.core_session_id.as_deref() == Some(core.core_session_id.as_str())
}

fn owns_terminal(row: &ThreadSession, terminal: &HcTerminal) -> bool {
    row.terminal_name.is_some()
        && terminal.name.as_deref() == row.terminal_name.as_deref()
        && terminal.label(BOT_LABEL) == Some(row.bot_id.as_str())
        && terminal.label(CHAT_LABEL) == Some(row.chat_id.as_str())
        && terminal.label("herdr.space").is_none()
}

fn resolve_sibling_binary(name: &str, env: &BTreeMap<String, String>) -> String {
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let candidate = dir.join(name);
        if fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.file_type().is_file() || meta.file_type().is_symlink()) {
            return candidate.to_string_lossy().into_owned();
        }
    }
    if let Some(path_var) = env.get("PATH").map(String::as_str)
        && let Some(found) = find_executable_in_path(name, path_var)
    {
        return found;
    }
    name.to_string()
}

fn resolve_tui_binary(env: &BTreeMap<String, String>) -> String {
    if let Some(override_bin) = env.get("HERDR_BOT_TUI_BIN").map(|v| v.trim())
        && !override_bin.is_empty()
        && !override_bin.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return override_bin.to_string();
    }
    resolve_sibling_binary("hc-bot-tui", env)
}

fn sqlite_thread_err(err: rusqlite::Error) -> CoreError {
    CoreError::Internal(format!("Thread session SQLite error: {err}"))
}

struct StoppingGuard {
    stopping: Arc<StdMutex<HashSet<String>>>,
    chat_id: String,
}

impl Drop for StoppingGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = self.stopping.lock() {
            set.remove(&self.chat_id);
        }
    }
}

impl ThreadManager {
    pub(crate) fn new(
        db: DbHandle,
        core: CoreHandle,
        hc: Arc<dyn HcClient>,
        config_dir: PathBuf,
        state_dir: PathBuf,
        env: BTreeMap<String, String>,
        secrets: Vec<String>,
    ) -> Self {
        Self {
            db,
            core,
            hc,
            config_dir,
            state_dir,
            env,
            secrets,
            pending: Arc::default(),
            stopping: Arc::default(),
        }
    }

    pub(crate) fn is_stopping(&self, chat_id: &str) -> bool {
        self.stopping
            .lock()
            .map(|set| set.contains(chat_id))
            .unwrap_or(false)
    }

    #[cfg(test)]
    pub(crate) fn mark_stopping_for_test(&self, chat_id: &str) -> impl Drop + use<> {
        self.stopping.lock().unwrap().insert(chat_id.to_owned());
        StoppingGuard {
            stopping: Arc::clone(&self.stopping),
            chat_id: chat_id.to_owned(),
        }
    }

    async fn lock_chat(&self, chat_id: &str) -> Result<OwnedMutexGuard<()>, ThreadError> {
        let mutex = {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| ThreadError::OperationFailed("Thread lock poisoned".into()))?;
            map.retain(|_, weak| weak.strong_count() > 0);
            if let Some(existing) = map.get(chat_id).and_then(Weak::upgrade) {
                existing
            } else {
                let created = Arc::new(AsyncMutex::new(()));
                map.insert(chat_id.to_owned(), Arc::downgrade(&created));
                created
            }
        };
        Ok(mutex.lock_owned().await)
    }

    fn clean_err(&self, message: &str) -> String {
        redact_text(message, &self.secrets)
    }

    fn load_session(&self, chat_id: &str) -> Result<Option<ThreadSession>, CoreError> {
        self.db.with_conn(|conn| {
            conn.query_row(
                "SELECT chat_id, bot_id, provider, model, effort, native_session_id,
                        terminal_id, terminal_name, instance_id, host_id, core_session_id, status
                 FROM bot_thread_sessions
                 WHERE chat_id = ?1",
                params![chat_id],
                |row| {
                    Ok(ThreadSession {
                        chat_id: row.get(0)?,
                        bot_id: row.get(1)?,
                        provider: row.get(2)?,
                        model: row.get(3)?,
                        effort: row.get(4)?,
                        native_session_id: row.get(5)?,
                        terminal_id: row.get(6)?,
                        terminal_name: row.get(7)?,
                        instance_id: row.get(8)?,
                        host_id: row.get(9)?,
                        core_session_id: row.get(10)?,
                        status: row.get(11)?,
                    })
                },
            )
            .optional()
            .map_err(sqlite_thread_err)
        })
    }

    fn save_session(&self, row: &ThreadSession, last_error: Option<&str>) -> Result<(), CoreError> {
        let now = now_ms() as i64;
        self.db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO bot_thread_sessions(
                    chat_id, bot_id, provider, model, effort, native_session_id,
                    terminal_id, terminal_name, instance_id, host_id, core_session_id,
                    status, last_error, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)
                 ON CONFLICT(chat_id) DO UPDATE SET
                    bot_id = excluded.bot_id,
                    provider = excluded.provider,
                    model = excluded.model,
                    effort = excluded.effort,
                    native_session_id = excluded.native_session_id,
                    terminal_id = excluded.terminal_id,
                    terminal_name = excluded.terminal_name,
                    instance_id = excluded.instance_id,
                    host_id = excluded.host_id,
                    core_session_id = excluded.core_session_id,
                    status = excluded.status,
                    last_error = excluded.last_error,
                    updated_at = excluded.updated_at",
                params![
                    row.chat_id,
                    row.bot_id,
                    row.provider,
                    row.model,
                    row.effort,
                    row.native_session_id,
                    row.terminal_id,
                    row.terminal_name,
                    row.instance_id,
                    row.host_id,
                    row.core_session_id,
                    row.status,
                    last_error,
                    now
                ],
            )
            .map_err(sqlite_thread_err)?;
            Ok(())
        })
    }

    fn resolve_verified_bot(
        &self,
        chat_id: &str,
        requested_bot_id: Option<&str>,
        previous: Option<&ThreadSession>,
    ) -> Result<String, ThreadError> {
        let existing_bot: Option<String> = self.db.with_conn(|conn| {
            conn.query_row(
                "SELECT bot_id FROM chats WHERE chat_id = ?1",
                params![chat_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sqlite_thread_err)
        })?;
        if let Some(expected) = existing_bot {
            if let Some(prev) = previous
                && prev.bot_id != expected
            {
                return Err(ThreadError::BotMismatch {
                    chat_id: chat_id.to_owned(),
                    expected,
                    requested: prev.bot_id.clone(),
                });
            }
            if let Some(req) = requested_bot_id
                && req != expected
            {
                return Err(ThreadError::BotMismatch {
                    chat_id: chat_id.to_owned(),
                    expected,
                    requested: req.to_owned(),
                });
            }
            return Ok(expected);
        }
        if let (Some(prev), Some(req)) = (previous, requested_bot_id)
            && prev.bot_id != req
        {
            return Err(ThreadError::BotMismatch {
                chat_id: chat_id.to_owned(),
                expected: prev.bot_id.clone(),
                requested: req.to_owned(),
            });
        }
        Ok(requested_bot_id
            .or_else(|| previous.map(|p| p.bot_id.as_str()))
            .unwrap_or("main")
            .to_owned())
    }

    async fn default_selection(&self, chat_id: &str, bot_id: &str) -> (String, String, String) {
        let active = match self.core.active_model_for_chat(Some(chat_id)).await {
            Ok(sel) => sel,
            Err(_) => self
                .core
                .model_catalog(None, Some(bot_id))
                .await
                .map(|(_, catalog)| catalog.active)
                .unwrap_or_default(),
        };
        let provider = if valid_provider(&active.provider) {
            active.provider
        } else {
            "auto".to_string()
        };
        let effort = if valid_effort(&active.effort) {
            active.effort
        } else {
            String::new()
        };
        (provider, active.model, effort)
    }

    fn prepare_bot(&self, bot_id: &str) -> Result<PathBuf, ThreadError> {
        if !is_valid_bot_id(bot_id) {
            return Err(ThreadError::InvalidInput("Invalid bot_id"));
        }
        let bots_root = self.config_dir.join("bots");
        ensure_private_directory(&bots_root)?;
        let bot_dir = bots_root.join(bot_id);
        ensure_private_directory(&bot_dir)?;
        write_atomic(&bot_dir.join("CLAUDE.md"), INSTRUCTIONS)
            .map_err(ThreadError::OperationFailed)?;
        write_atomic(&bot_dir.join("AGENTS.md"), INSTRUCTIONS)
            .map_err(ThreadError::OperationFailed)?;

        let cli_bin = resolve_sibling_binary("hc-bot", &self.env);
        let mcp = json!({
            "mcpServers": {
                "herdr-bot": {
                    "command": cli_bin,
                    "args": ["mcp"],
                    "env": {
                        "HERDR_BOT_ID": bot_id,
                        "HERDR_BOT_DIR": bot_dir.to_string_lossy(),
                        "HERDR_BOT_CONFIG_DIR": self.config_dir.to_string_lossy(),
                        "HERDR_BOT_STATE_DIR": self.state_dir.to_string_lossy(),
                    }
                }
            }
        });
        let mcp_text = format!(
            "{}\n",
            serde_json::to_string_pretty(&mcp).map_err(|e| ThreadError::OperationFailed(e.to_string()))?
        );
        write_atomic(&bot_dir.join(".mcp.json"), &mcp_text)
            .map_err(ThreadError::OperationFailed)?;

        let projects_path = bot_dir.join("projects.md");
        match fs::symlink_metadata(&projects_path) {
            Ok(meta) if !meta.file_type().is_file() => {
                return Err(ThreadError::OperationFailed(
                    "Expected a regular projects.md".into(),
                ));
            }
            Ok(_) => {}
            Err(_) => {
                let main_projects = bots_root.join("main").join("projects.md");
                let body = fs::symlink_metadata(&main_projects)
                    .ok()
                    .filter(|meta| meta.file_type().is_file())
                    .and_then(|_| fs::read_to_string(&main_projects).ok())
                    .unwrap_or_else(|| "# Open Herdr projects\n".to_string());
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&projects_path)
                    .map_err(|e| ThreadError::OperationFailed(format!("create projects.md: {e}")))?;
                file.write_all(body.as_bytes())
                    .map_err(|e| ThreadError::OperationFailed(format!("write projects.md: {e}")))?;
            }
        }
        Ok(bot_dir)
    }

    fn launch_args(&self, chat_id: &str, bot_dir: &Path, terminal_name: &str, bot_id: &str) -> Vec<String> {
        let tui_bin = resolve_tui_binary(&self.env);
        vec![
            "--bg".into(),
            "--outlive-parent".into(),
            "--no-parent".into(),
            "--no-notify".into(),
            "--name".into(),
            terminal_name.into(),
            "--cwd".into(),
            bot_dir.to_string_lossy().into_owned(),
            "--label".into(),
            format!("{BOT_LABEL}={bot_id}"),
            "--label".into(),
            format!("{CHAT_LABEL}={chat_id}"),
            "--".into(),
            "/usr/bin/env".into(),
            format!("HERDR_BOT_CONFIG_DIR={}", self.config_dir.to_string_lossy()),
            format!("HERDR_BOT_STATE_DIR={}", self.state_dir.to_string_lossy()),
            tui_bin,
            format!("--chat={chat_id}"),
        ]
    }

    async fn find_terminal(&self, row: &ThreadSession) -> Result<Option<HcTerminal>, String> {
        if row.terminal_name.is_none()
            || row.host_id.is_none()
            || row.core_session_id.is_none()
            || row.status == "stopped"
        {
            return Ok(None);
        }
        let core_before = self.hc.core_session().await.map_err(|e| e.to_string())?;
        if !same_core(row, &core_before) {
            return Ok(None);
        }
        let terminal = if let Some(tid) = row.terminal_id.as_deref() {
            match self.hc.get(tid).await {
                Ok(t) => Some(t),
                Err(err) if err.is_missing() => None,
                Err(err) => return Err(err.to_string()),
            }
        } else {
            self.hc
                .ls()
                .await
                .map_err(|e| e.to_string())?
                .into_iter()
                .find(|candidate| owns_terminal(row, candidate) && candidate.state.as_deref() == Some("live"))
        };
        let Some(terminal) = terminal else {
            return Ok(None);
        };
        let Some(key) = instance_key(&terminal) else {
            return Ok(None);
        };
        if !owns_terminal(row, &terminal) {
            return Ok(None);
        }
        if let Some(expected_id) = row.terminal_id.as_deref()
            && (terminal.address != expected_id
                || row.instance_id.as_deref() != Some(key.as_str()))
        {
            return Ok(None);
        }
        let core_after = self.hc.core_session().await.map_err(|e| e.to_string())?;
        Ok(same_core(row, &core_after).then_some(terminal))
    }

    async fn kill_terminal(&self, terminal: &HcTerminal) -> Result<(), String> {
        let target = terminal.name.as_deref().unwrap_or(&terminal.address);
        match self.hc.kill(target).await {
            Ok(()) => Ok(()),
            Err(err) if err.is_missing() => Ok(()),
            Err(_) => Err(format!("Could not stop Bot terminal {}", terminal.address)),
        }
    }

    fn bind_session(row: &mut ThreadSession, terminal: &HcTerminal) -> Result<(), String> {
        let instance = instance_key(terminal)
            .ok_or_else(|| "Core did not identify the Bot terminal instance".to_string())?;
        row.terminal_id = Some(terminal.address.clone());
        row.instance_id = Some(instance);
        row.status = "running".to_string();
        Ok(())
    }

    pub(crate) async fn open_thread(
        &self,
        req: ThreadOpenRequest,
    ) -> Result<ThreadOpenResponse, ThreadError> {
        if !valid_line(&req.chat_id, 512)
            || req.bot_id.as_deref().is_some_and(|b| !is_valid_bot_id(b))
            || req.provider.as_deref().is_some_and(|p| !valid_provider(p))
            || req.model.as_deref().is_some_and(|m| !valid_model(m))
            || req.effort.as_deref().is_some_and(|e| !valid_effort(e))
            || req
                .title
                .as_deref()
                .is_some_and(|t| t.encode_utf16().count() > 512)
            || req
                .scope_repo
                .as_deref()
                .is_some_and(|s| s.encode_utf16().count() > 512)
        {
            return Err(ThreadError::InvalidInput("Invalid thread open payload"));
        }

        let _guard = self.lock_chat(&req.chat_id).await?;
        let previous = self.load_session(&req.chat_id)?;
        let bot = self.resolve_verified_bot(&req.chat_id, req.bot_id.as_deref(), previous.as_ref())?;
        let resume = req.resume && previous.as_ref().is_some_and(|p| p.bot_id == bot);
        let (def_provider, def_model, def_effort) = self.default_selection(&req.chat_id, &bot).await;
        let native_session_id = if resume {
            previous
                .as_ref()
                .map(|p| p.native_session_id.clone())
                .filter(|id| !id.is_empty())
                .unwrap_or_else(|| Uuid::new_v4().to_string())
        } else {
            Uuid::new_v4().to_string()
        };
        let short_id: String = Uuid::new_v4().simple().to_string().chars().take(28).collect();
        let starting = ThreadSession {
            chat_id: req.chat_id.clone(),
            bot_id: bot.clone(),
            provider: def_provider.clone(),
            model: def_model.clone(),
            effort: def_effort.clone(),
            native_session_id,
            terminal_id: None,
            terminal_name: Some(format!("bot-{short_id}")),
            instance_id: None,
            host_id: None,
            core_session_id: None,
            status: "starting".to_string(),
        };

        let mut current = previous.clone().unwrap_or_else(|| starting.clone());
        let mut reused = false;
        let setup_res: Result<(), String> = async {
            self.db.with_conn(|conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(sqlite_thread_err)?;
                let ensured = ensure_chat_in(
                    &tx,
                    &EnsureChatParams {
                        chat_id: &req.chat_id,
                        bot_id: Some(&bot),
                        channel: Some("herdr_local"),
                        external_thread_id: None,
                        scope_space_id: None,
                        scope_repo: req.scope_repo.as_deref(),
                    },
                    &self.secrets,
                )?;
                if ensured.bot_id != bot {
                    return Err(CoreError::Conflict {
                        code: "bot_mismatch",
                        message: format!(
                            "Chat {} belongs to bot {}, not {bot}",
                            req.chat_id, ensured.bot_id
                        ),
                    });
                }
                tx.execute(
                    "UPDATE chats SET archived_at = NULL WHERE chat_id = ?1 AND archived_at IS NOT NULL",
                    params![req.chat_id],
                )
                .map_err(sqlite_thread_err)?;
                if let Some(raw_title) = req.title.as_deref() {
                    let collapsed = collapse_title(raw_title, &self.secrets);
                    if !collapsed.is_empty() {
                        tx.execute(
                            "UPDATE chats SET title = ?1 WHERE chat_id = ?2",
                            params![collapsed, req.chat_id],
                        )
                        .map_err(sqlite_thread_err)?;
                    }
                }
                tx.commit().map_err(sqlite_thread_err)?;
                Ok(())
            })
            .map_err(|e| e.to_string())?;

            let bot_dir = self.prepare_bot(&bot).map_err(|e| e.to_string())?;
            let old_terminal = match previous.as_ref() {
                Some(prev) => self.find_terminal(prev).await?,
                None => None,
            };

            if resume
                && let Some(term) = old_terminal.as_ref()
                && term.state.as_deref() == Some("live")
            {
                Self::bind_session(&mut current, term)?;
                reused = true;
            } else {
                if let Some(term) = old_terminal.as_ref()
                    && term.state.as_deref() == Some("live")
                {
                    self.kill_terminal(term).await?;
                }
                if !req.resume {
                    self.db
                        .with_conn(|conn| {
                            conn.execute(
                                "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1 WHERE chat_id = ?1",
                                params![req.chat_id],
                            )
                            .map_err(sqlite_thread_err)?;
                            Ok(())
                        })
                        .map_err(|e| e.to_string())?;
                }
                let core_session = self.hc.core_session().await.map_err(|e| e.to_string())?;
                current = starting.clone();
                current.host_id = Some(core_session.host_id);
                current.core_session_id = Some(core_session.core_session_id);
                self.save_session(&current, None).map_err(|e| e.to_string())?;

                let args = self.launch_args(
                    &req.chat_id,
                    &bot_dir,
                    current.terminal_name.as_deref().unwrap_or(""),
                    &bot,
                );
                let terminal = self.hc.run_terminal(&args).await.map_err(|e| e.to_string())?;
                let after = self.hc.core_session().await.map_err(|e| e.to_string())?;
                if !same_core(&current, &after) || !owns_terminal(&current, &terminal) {
                    return Err("Core returned a different Bot terminal".to_string());
                }
                Self::bind_session(&mut current, &terminal)?;
                if terminal.state.as_deref() != Some("live") {
                    return Err("Bot terminal exited during startup".to_string());
                }
            }
            Ok(())
        }
        .await;

        if let Err(err) = setup_res {
            let clean = self.clean_err(&err);
            let mut failed = current;
            failed.provider = def_provider;
            failed.model = def_model;
            failed.effort = def_effort;
            failed.status = "failed".to_string();
            let _ = self.save_session(&failed, Some(&clean));
            return Err(ThreadError::OperationFailed(clean));
        }

        let (latest_provider, latest_model, latest_effort) =
            self.default_selection(&req.chat_id, &bot).await;
        let provider = req.provider.clone().unwrap_or_else(|| latest_provider.clone());
        let model = req.model.clone().unwrap_or_else(|| {
            if provider == latest_provider {
                latest_model.clone()
            } else {
                String::new()
            }
        });
        let effort = req.effort.clone().unwrap_or_else(|| latest_effort.clone());
        let explicit = req.provider.is_some() || req.model.is_some() || req.effort.is_some();
        if explicit {
            let patch = ModelSelectionPatch {
                provider: Some(provider.clone()),
                model: Some(model.clone()),
                effort: (req.effort.is_some() || !effort.is_empty()).then(|| effort.clone()),
            };
            if let Err(err) = self
                .core
                .select_model(
                    SelectModelRequest {
                        patch,
                        source_chat_id: Some(req.chat_id.clone()),
                        bot_id: Some(bot.clone()),
                    },
                    std::slice::from_ref(&req.chat_id),
                )
                .await
            {
                let mut reverted = current;
                reverted.provider = latest_provider;
                reverted.model = latest_model;
                reverted.effort = latest_effort;
                let _ = self.save_session(&reverted, Some(&self.clean_err(&err.to_string())));
                return Err(ThreadError::Core(err));
            }
        }

        current.provider = provider.clone();
        current.model = model.clone();
        current.effort = effort.clone();
        current.status = "running".to_string();
        self.save_session(&current, None)?;
        self.core.notify_wakeups();

        Ok(ThreadOpenResponse {
            ok: true,
            chat_id: current.chat_id,
            bot_id: current.bot_id,
            provider,
            model,
            effort,
            terminal_id: current.terminal_id,
            terminal_name: current.terminal_name,
            session_id: current.native_session_id,
            status: "running".to_string(),
            reused,
        })
    }

    pub(crate) async fn stop_thread(
        &self,
        req: ThreadStopRequest,
    ) -> Result<ThreadStopResponse, ThreadError> {
        if !valid_line(&req.chat_id, 512) {
            return Err(ThreadError::InvalidInput("Invalid chat_id"));
        }
        let _guard = self.lock_chat(&req.chat_id).await?;
        self.stop_inner(&req.chat_id, ThreadArchivePolicy::Never).await?;
        Ok(ThreadStopResponse {
            ok: true,
            chat_id: req.chat_id,
            stopped: true,
        })
    }

    pub(crate) async fn close_thread(
        &self,
        req: ThreadCloseRequest,
    ) -> Result<ThreadCloseResponse, ThreadError> {
        if !valid_line(&req.chat_id, 512) {
            return Err(ThreadError::InvalidInput("Invalid chat_id"));
        }
        if req.archive == ThreadArchivePolicy::Always && is_home_chat_id(&req.chat_id) {
            return Err(ThreadError::CannotArchiveHomeChat);
        }
        let _guard = self.lock_chat(&req.chat_id).await?;
        let archived = self.stop_inner(&req.chat_id, req.archive).await?;
        Ok(ThreadCloseResponse {
            ok: true,
            chat_id: req.chat_id,
            stopped: true,
            archived,
        })
    }

    async fn stop_inner(
        &self,
        chat_id: &str,
        archive: ThreadArchivePolicy,
    ) -> Result<bool, ThreadError> {
        {
            let mut set = self
                .stopping
                .lock()
                .map_err(|_| ThreadError::OperationFailed("Stopping set poisoned".into()))?;
            set.insert(chat_id.to_owned());
        }
        let _stopping_guard = StoppingGuard {
            stopping: Arc::clone(&self.stopping),
            chat_id: chat_id.to_owned(),
        };

        let result: Result<bool, ThreadError> = async {
            let (has_user, has_internal) = self.db.with_conn(|conn| {
                let user: bool = conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM chat_turns WHERE chat_id = ?1 AND turn_kind = 'user' AND status IN ('queued','running','needs_you'))",
                        params![chat_id],
                        |r| r.get(0),
                    )
                    .map_err(sqlite_thread_err)?;
                let internal: bool = conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM chat_turns WHERE chat_id = ?1 AND turn_kind <> 'user' AND status IN ('queued','running','needs_you'))",
                        params![chat_id],
                        |r| r.get(0),
                    )
                    .map_err(sqlite_thread_err)?;
                Ok((user, internal))
            })?;
            if !has_internal || has_user {
                let _ = self.core.cancel_turn(Some(chat_id), None, None).await;
            }
            if let Some(row) = self.load_session(chat_id)?
                && let Some(terminal) = self.find_terminal(&row).await.map_err(ThreadError::OperationFailed)?
                && terminal.state.as_deref() == Some("live")
            {
                self.kill_terminal(&terminal)
                    .await
                    .map_err(ThreadError::OperationFailed)?;
            }

            let now = now_ms() as i64;
            let archived = self.db.with_conn(|conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(sqlite_thread_err)?;
                let interrupted_turns: Vec<String> = {
                    let mut stmt = tx
                        .prepare(
                            "UPDATE chat_turns SET status = 'interrupted', completed_at = ?1
                             WHERE chat_id = ?2 AND turn_kind = 'user'
                               AND status IN ('queued','running','needs_you')
                             RETURNING turn_id",
                        )
                        .map_err(sqlite_thread_err)?;
                    stmt.query_map(params![now, chat_id], |row| row.get(0))
                        .map_err(sqlite_thread_err)?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(sqlite_thread_err)?
                };
                for turn_id in interrupted_turns {
                    tx.execute(
                        "INSERT INTO chat_events(chat_id, turn_id, kind, payload_json, created_at)
                         VALUES (?1, ?2, 'turn_done', ?3, ?4)",
                        params![
                            chat_id,
                            turn_id,
                            json!({ "status": "interrupted", "turn_kind": "user" }).to_string(),
                            now
                        ],
                    )
                    .map_err(sqlite_thread_err)?;
                }
                tx.execute(
                    "UPDATE bot_thread_sessions
                     SET status = 'stopped', terminal_id = NULL, terminal_name = NULL,
                         instance_id = NULL, last_error = NULL, updated_at = ?1
                     WHERE chat_id = ?2",
                    params![now, chat_id],
                )
                .map_err(sqlite_thread_err)?;

                let should_archive = match archive {
                    ThreadArchivePolicy::Always => true,
                    ThreadArchivePolicy::Never => false,
                    ThreadArchivePolicy::IfEmpty => {
                        if is_home_chat_id(chat_id) {
                            false
                        } else {
                            let has_any_user_turn: bool = tx
                                .query_row(
                                    "SELECT EXISTS(SELECT 1 FROM chat_turns WHERE chat_id = ?1 AND turn_kind = 'user')",
                                    params![chat_id],
                                    |r| r.get(0),
                                )
                                .map_err(sqlite_thread_err)?;
                            !has_any_user_turn
                        }
                    }
                };
                if should_archive {
                    tx.execute(
                        "UPDATE chats SET archived_at = COALESCE(archived_at, ?1) WHERE chat_id = ?2",
                        params![now, chat_id],
                    )
                    .map_err(sqlite_thread_err)?;
                }
                tx.commit().map_err(sqlite_thread_err)?;
                Ok(should_archive)
            })?;
            self.core.notify_wakeups();
            Ok(archived)
        }
        .await;

        if let Err(err) = &result {
            let clean = self.clean_err(&err.to_string());
            if let Ok(Some(row)) = self.load_session(chat_id) {
                let _ = self.save_session(&row, Some(&clean));
            }
        }
        result
    }

    pub(crate) fn sync_projects(
        &self,
        req: ProjectsSyncRequest,
    ) -> Result<ProjectsSyncResponse, ThreadError> {
        if req.projects.len() > 1000 {
            return Err(ThreadError::InvalidInput("Too many projects"));
        }
        let mut lines = Vec::with_capacity(req.projects.len() + 3);
        lines.push("# Open Herdr projects".to_string());
        lines.push(String::new());
        for ProjectEntry {
            name,
            path,
            branch,
            space_id,
        } in &req.projects
        {
            let trimmed_name = name.trim();
            if trimmed_name.is_empty()
                || trimmed_name.encode_utf16().count() > 512
                || !valid_line(path, 4096)
                || !Path::new(path).is_absolute()
                || branch
                    .as_deref()
                    .is_some_and(|b| b.encode_utf16().count() > 512)
                || space_id
                    .as_deref()
                    .is_some_and(|s| s.encode_utf16().count() > 512)
            {
                return Err(ThreadError::InvalidInput("Invalid project entry"));
            }
            let safe_path = sanitize_single_line(path, &self.secrets).replace('`', " ");
            let mut line = format!(
                "- {} — `{safe_path}`",
                escape_markdown(trimmed_name, &self.secrets)
            );
            if let Some(b) = branch.as_deref().filter(|s| !s.is_empty()) {
                line.push_str(&format!(" · branch {}", escape_markdown(b, &self.secrets)));
            }
            if let Some(sid) = space_id.as_deref().filter(|s| !s.is_empty()) {
                line.push_str(&format!(" · Space {}", escape_markdown(sid, &self.secrets)));
            }
            lines.push(line);
        }
        lines.push(String::new());
        let body = lines.join("\n");

        let bots_root = self.config_dir.join("bots");
        let main_dir = bots_root.join("main");
        ensure_private_directory(&bots_root)?;
        ensure_private_directory(&main_dir)?;
        let main_path = main_dir.join("projects.md");
        write_atomic(&main_path, &body).map_err(ThreadError::OperationFailed)?;

        if let Ok(entries) = fs::read_dir(&bots_root) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(bot_id) = name.to_str() else {
                    continue;
                };
                if bot_id == "main" || !is_valid_bot_id(bot_id) {
                    continue;
                }
                if entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                    let dir = entry.path();
                    ensure_private_directory(&dir)?;
                    write_atomic(&dir.join("projects.md"), &body)
                        .map_err(ThreadError::OperationFailed)?;
                }
            }
        }

        Ok(ProjectsSyncResponse {
            ok: true,
            count: req.projects.len(),
            path: main_path.to_string_lossy().into_owned(),
        })
    }

    pub(crate) async fn notify(&self, chat_id: &str, message: &str) -> bool {
        let Ok(_guard) = self.lock_chat(chat_id).await else {
            return false;
        };
        let Ok(Some(row)) = self.load_session(chat_id) else {
            return false;
        };
        let Ok(Some(terminal)) = self.find_terminal(&row).await else {
            return false;
        };
        if terminal.state.as_deref() != Some("live") {
            return false;
        }
        let target = terminal.name.as_deref().unwrap_or(&terminal.address);
        let clean = sanitize_single_line(message, &self.secrets);
        self.hc.send(target, &clean).await.is_ok()
    }
}
