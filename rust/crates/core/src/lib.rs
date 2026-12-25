mod adapters;
mod agents;
mod approval;
mod board;
mod brain;
mod config;
mod db;
mod effort;
mod evolution;
mod gateway;
mod harvester;
mod memory;
mod memory_ops;
mod memory_pub;
mod migrate;
mod pool;
mod redact;
mod repo_id;

use std::collections::BTreeMap;
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use herdr_bot_protocol::{
    CancelChatResponse, ChatApprovalsResponse, ChatClearResponse, ChatEnsureRequest,
    ChatEnsureResponse, ChatThreadsResponse, ChatTurnsResponse, CorrectionRecord,
    CorrectionRequest, DecideApprovalRequest, DecideApprovalResponse, EndpointFile, EventsPage,
    ListRunsResponse, MemoryRecallResponse, ModelCatalog, ModelSelection, OrcaBoardResponse,
    OrcaItemActionInput, OrcaItemActionResponse, PermissionMode, PermissionsResponse,
    SelectModelRequest, SelectModelResponse, SendChatInput, SendChatResponse,
    SetPermissionModeRequest, StatsResponse, SummaryResponse,
};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::brain::BotRuntimeManager;
pub use agents::{DiscoverAgentsOptions, ResolvedCliLaunch, find_executable_in_path,
    parse_safe_env_overrides, resolve_worker_launch};
pub use board::{get_stats, list_runs};
pub use config::{
    BotConfig, BotDescriptor, WorkerIsolation, collect_runtime_secrets, describe_bot,
    ensure_private_directory, find_bot_directory, is_valid_bot_id, list_bots, load_bot_config,
    read_bot_settings,
};
pub use db::{ChatRow, DbHandle, EnsureChatParams, append_event_in, ensure_chat_in, ensure_run_summary_turn_in_tx, now_ms};
pub use evolution::{
    adopt_candidate, approve_promotion, evaluate_candidate, list_skills_and_grants,
    propose_candidates,
};
pub use harvester::{BackfillResult, backfill_transcripts, handle_hook_event};
pub use memory::{
    EpisodeRow, MemoryAccess, MemorySearchHit, MemorySearchOptions, episode_scope_record,
    memory_recall, repo_pitfalls_in, sanitize_repo_slug, search_memory_in,
};
pub use memory_ops::{
    EpisodeInput, distill_episode, forget_episode, rollback_memory_commit, run_memory_gc,
    run_reflection, undo_last_memory_commit,
};
pub use memory_pub::{MemoryGit, reconcile_memory_on_startup};
pub use redact::{redact_json, redact_text, sha256_utf16le_hex, strip_vt};
pub use repo_id::{RepositoryScope, canonical_repo_id, repository_slug, try_canonical_repo_id};

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("{0}")]
    InvalidInput(String),
    #[error("unauthorized")]
    Unauthorized,
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{message}")]
    Conflict { code: &'static str, message: String },
    #[error("{message}")]
    Unavailable { code: &'static str, message: String },
    #[error("{0}")]
    Internal(String),
}

pub type CoreResult<T> = Result<T, CoreError>;

#[derive(Clone)]
pub struct CoreConfig {
    pub state_dir: PathBuf,
    pub config_dir: PathBuf,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}

/// Owns the discovery files and uses the same directory lock as TS botd.
pub struct InstanceLock {
    state_dir: PathBuf,
    endpoint: Option<OwnedFile>,
    pid: Option<OwnedFile>,
    _lock: OwnedFile,
    // This field must be dropped after the owned files.
    _directory: File,
}

impl InstanceLock {
    pub fn acquire(state_dir: impl AsRef<Path>) -> CoreResult<Self> {
        let state_dir = std::path::absolute(state_dir).map_err(lock_io)?;
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&state_dir)
            .map_err(lock_io)?;
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&state_dir)
            .map_err(lock_io)?;
        let metadata = directory.metadata().map_err(lock_io)?;
        // SAFETY: getuid takes no arguments and returns the calling process's UID.
        if metadata.uid() != unsafe { libc::getuid() } {
            return Err(CoreError::Forbidden(
                "Expected an owned state directory".into(),
            ));
        }
        if metadata.mode() & 0o777 != 0o700 {
            directory
                .set_permissions(fs::Permissions::from_mode(0o700))
                .map_err(lock_io)?;
        }

        let path = state_dir.join("botd.lock");
        // SAFETY: directory owns the fd for the entire lock lifetime.
        if unsafe { libc::flock(directory.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let error = io::Error::last_os_error();
            return Err(if error.kind() == io::ErrorKind::WouldBlock {
                lock_conflict(&path)
            } else {
                lock_io(error)
            });
        }

        let mut lock = match OwnedFile::create(path.clone()) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                clear_stale_lock(&path)?;
                OwnedFile::create(path).map_err(lock_io)?
            }
            result => result.map_err(lock_io)?,
        };
        writeln!(lock.file, "{}", std::process::id()).map_err(lock_io)?;
        Ok(Self {
            state_dir,
            endpoint: None,
            pid: None,
            _lock: lock,
            _directory: directory,
        })
    }

    /// Publish the endpoint atomically once the daemon is ready to receive requests.
    pub fn write_endpoint(&mut self, endpoint: &EndpointFile) -> CoreResult<()> {
        let mut body = serde_json::to_vec_pretty(endpoint)
            .map_err(|error| CoreError::Internal(error.to_string()))?;
        body.push(b'\n');
        let pid = format!("{}\n", std::process::id());
        self.pid = Some(OwnedFile::write_atomic(
            self.state_dir.join("botd.pid"),
            pid.as_bytes(),
        )?);
        self.endpoint = Some(OwnedFile::write_atomic(
            self.state_dir.join("endpoint.json"),
            &body,
        )?);
        Ok(())
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        drop(self.endpoint.take());
        drop(self.pid.take());
        // _lock is dropped before _directory releases the advisory lock.
    }
}

struct OwnedFile {
    path: PathBuf,
    file: File,
}

impl OwnedFile {
    fn create(path: PathBuf) -> io::Result<Self> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        Ok(Self { path, file })
    }

    fn write_atomic(path: PathBuf, contents: &[u8]) -> CoreResult<Self> {
        let tmp = path.with_extension(format!("tmp.{}", Uuid::new_v4()));
        let mut owned = Self::create(tmp).map_err(lock_io)?;
        owned.file.write_all(contents).map_err(lock_io)?;
        fs::rename(&owned.path, &path).map_err(lock_io)?;
        owned.path = path;
        Ok(owned)
    }
}

impl Drop for OwnedFile {
    fn drop(&mut self) {
        if let Ok(owner) = self.file.metadata()
            && matches_file(&self.path, &owner)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn matches_file(path: &Path, owner: &Metadata) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|current| current.dev() == owner.dev() && current.ino() == owner.ino())
}

fn clear_stale_lock(path: &Path) -> CoreResult<()> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(lock_io)?;
    let owner = file.metadata().map_err(lock_io)?;
    let invalid = || CoreError::Internal(format!("Invalid daemon lock file: {}", path.display()));
    if !owner.is_file() || owner.nlink() != 1 || owner.len() > 64 || !matches_file(path, &owner) {
        return Err(invalid());
    }
    let mut contents = String::new();
    file.take(65)
        .read_to_string(&mut contents)
        .map_err(lock_io)?;
    if contents.len() > 64 {
        return Err(invalid());
    }
    let record = contents.trim();
    if !record.is_empty() {
        let pid: libc::pid_t = record.parse().map_err(|_| invalid())?;
        if pid <= 0 || pid.to_string() != record {
            return Err(invalid());
        }
        // SAFETY: signal 0 queries a positive PID's liveness without sending a signal.
        if unsafe { libc::kill(pid, 0) } == 0 {
            return Err(lock_conflict(path));
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EPERM) => return Err(lock_conflict(path)),
            Some(libc::ESRCH) => {}
            _ => return Err(lock_io(error)),
        }
    }
    if !matches_file(path, &owner) {
        return Err(invalid());
    }
    fs::remove_file(path).map_err(lock_io)
}

fn lock_io(error: io::Error) -> CoreError {
    CoreError::Internal(format!("Daemon instance files: {error}"))
}

fn lock_conflict(path: &Path) -> CoreError {
    CoreError::Conflict {
        code: "already_running",
        message: format!("Daemon is already running (lock: {})", path.display()),
    }
}

struct CoreInner {
    config: CoreConfig,
    db: DbHandle,
    runtimes: Arc<BotRuntimeManager>,
    wakeups: broadcast::Sender<()>,
}

/// Asynchronous API for the daemon transport.
#[derive(Clone)]
pub struct CoreHandle {
    inner: Arc<CoreInner>,
}

async fn run_blocking<F, T>(f: F) -> CoreResult<T>
where
    F: FnOnce() -> CoreResult<T> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| CoreError::Internal(format!("Blocking task failed: {e}")))?
}

impl CoreHandle {
    pub fn db(&self) -> DbHandle {
        self.inner.db.clone()
    }

    pub fn notify_wakeups(&self) {
        let _ = self.inner.wakeups.send(());
    }

    pub fn wake_summary_turns(&self, bot_id: &str) {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let bot_id = bot_id.to_owned();
        tokio::spawn(async move {
            let result = async {
                let engine = run_blocking(move || runtimes.get_or_init(&bot_id)).await?;
                engine.wake_summary_turns().await
            }.await;
            if let Err(err) = result {
                eprintln!("[herdr-bot] Could not wake Run summary: {err}");
            }
        });
    }

    pub async fn open(config: CoreConfig) -> CoreResult<Self> {
        let (wakeups, _) = broadcast::channel(256);
        let wakeups_clone = wakeups.clone();

        let (inner, summary_bots) = run_blocking(move || {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&config.state_dir)
                .map_err(|e| {
                    CoreError::Internal(format!(
                        "Create state_dir {}: {e}",
                        config.state_dir.display()
                    ))
                })?;

            let db_path = config.state_dir.join("botd.sqlite");
            let db = DbHandle::open(&db_path)?;
            let runtimes = Arc::new(BotRuntimeManager::new(
                config.clone(),
                db.clone(),
                wakeups_clone.clone(),
            ));
            // Seed & initialize the main bot runtime immediately so bot.toml / SOUL.md exist.
            let main_engine = runtimes.get_or_init("main")?;
            let memory_dir = config.config_dir.join("memory");
            memory_pub::reconcile_memory_on_startup(&db, &memory_dir, &main_engine.secrets)?;
            let recovered = db.recover_interrupted_turns(None, &main_engine.secrets)?;
            if !recovered.is_empty() {
                let _ = wakeups_clone.send(());
            }
            let summary_bots = db.recover_summary_turns(&main_engine.secrets)?;
            Ok((Arc::new(CoreInner {
                config,
                db,
                runtimes,
                wakeups: wakeups_clone,
            }), summary_bots))
        })
        .await?;

        let core = Self { inner };
        for bot_id in summary_bots {
            core.wake_summary_turns(&bot_id);
        }
        Ok(core)
    }

    /// Read durable events from the last consumed cursor after each wakeup.
    pub fn subscribe_wakeups(&self) -> broadcast::Receiver<()> {
        self.inner.wakeups.subscribe()
    }

    pub async fn enqueue_turn(&self, input: SendChatInput) -> CoreResult<SendChatResponse> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let chat_id = input.chat_id.clone();
        let engine = run_blocking(move || {
            let bot_id = runtimes.resolve_bot_id_for_chat(Some(&chat_id))?;
            runtimes.get_or_init(&bot_id)
        })
        .await?;
        engine.enqueue_turn(input).await
    }

    /// Returns the resolved chat ID along with the cancellation result.
    pub async fn cancel_turn(
        &self,
        chat_id: Option<&str>,
        turn_id: Option<&str>,
        fallback_chat_id: Option<&str>,
    ) -> CoreResult<(String, CancelChatResponse)> {
        let chat_owned = chat_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let turn_owned = turn_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let fallback_owned = fallback_chat_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let db = self.inner.db.clone();
        let runtimes = Arc::clone(&self.inner.runtimes);
        let turn_for_lookup = turn_owned.clone();

        let (resolved_chat_id, engine) = run_blocking(move || {
            let resolved = if let Some(cid) = chat_owned {
                cid
            } else if let Some(ref tid) = turn_for_lookup {
                db.get_turn(tid)?
                    .map(|t| t.chat_id)
                    .or(fallback_owned)
                    .unwrap_or_else(|| "default".to_string())
            } else {
                fallback_owned.unwrap_or_else(|| "default".to_string())
            };
            let bot_id = runtimes.resolve_bot_id_for_chat(Some(&resolved))?;
            let engine = runtimes.get_or_init(&bot_id)?;
            Ok((resolved, engine))
        })
        .await?;

        let resp = engine
            .cancel_turn(&resolved_chat_id, turn_owned.as_deref())
            .await?;
        Ok((resolved_chat_id, resp))
    }

    pub async fn list_events(
        &self,
        chat_id: Option<&str>,
        after_seq: u64,
        limit: usize,
    ) -> CoreResult<EventsPage> {
        let db = self.inner.db.clone();
        let chat_owned = chat_id.map(ToString::to_string);
        run_blocking(move || db.list_events_after(chat_owned.as_deref(), after_seq, limit)).await
    }

    pub async fn read_turn_snapshot(
        &self,
        chat_id: &str,
        limit: usize,
    ) -> CoreResult<ChatTurnsResponse> {
        let db = self.inner.db.clone();
        let chat_owned = chat_id.to_string();
        run_blocking(move || db.read_turn_snapshot(&chat_owned, limit)).await
    }

    pub async fn ensure_chat(&self, input: ChatEnsureRequest) -> CoreResult<ChatEnsureResponse> {
        let db = self.inner.db.clone();
        let config_dir = self.inner.config.config_dir.clone();
        let runtimes = Arc::clone(&self.inner.runtimes);
        run_blocking(move || {
            if let Some(ref bid) = input.bot_id
                && (!is_valid_bot_id(bid) || find_bot_directory(&config_dir, bid).is_none())
            {
                return Err(CoreError::NotFound(format!("bot_not_found: {bid}")));
            }
            let secrets = runtimes.main_secrets();
            db.ensure_chat_response(
                &input.chat_id,
                input.bot_id.as_deref(),
                input.scope_repo.as_deref(),
                &secrets,
            )
        })
        .await
    }

    pub async fn warm_chat(&self, chat_id: &str) -> CoreResult<()> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let chat_owned = chat_id.to_string();
        let engine = run_blocking(move || {
            let bot_id = runtimes.resolve_bot_id_for_chat(Some(&chat_owned))?;
            runtimes.get_or_init(&bot_id)
        })
        .await?;
        engine.warm_chat(chat_id).await
    }

    pub async fn clear_chat_context(&self, chat_id: &str) -> CoreResult<ChatClearResponse> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let chat_owned = chat_id.to_string();
        let engine = run_blocking(move || {
            let bot_id = runtimes.resolve_bot_id_for_chat(Some(&chat_owned))?;
            runtimes.get_or_init(&bot_id)
        })
        .await?;
        engine.clear_chat_context(chat_id).await
    }

    pub async fn list_chats(
        &self,
        bot_id: &str,
        include_archived: bool,
    ) -> CoreResult<ChatThreadsResponse> {
        let db = self.inner.db.clone();
        let config_dir = self.inner.config.config_dir.clone();
        let runtimes = Arc::clone(&self.inner.runtimes);
        let bid = bot_id.to_string();
        run_blocking(move || {
            if !is_valid_bot_id(&bid) {
                return Err(CoreError::InvalidInput(format!("Invalid bot_id: {bid}")));
            }
            let secrets = if find_bot_directory(&config_dir, &bid).is_some() {
                runtimes
                    .get_or_init(&bid)
                    .map(|e| e.secrets.clone())
                    .unwrap_or_else(|_| runtimes.main_secrets())
            } else {
                runtimes.main_secrets()
            };
            let threads = db.list_chats(&bid, include_archived, &secrets)?;
            Ok(ChatThreadsResponse {
                ok: true,
                bot_id: bid,
                threads,
            })
        })
        .await
    }

    pub async fn active_model_for_chat(
        &self,
        chat_id: Option<&str>,
    ) -> CoreResult<ModelSelection> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let chat_owned = chat_id.map(ToString::to_string);
        run_blocking(move || {
            let bot_id = runtimes.resolve_bot_id_for_chat(chat_owned.as_deref())?;
            let engine = runtimes.get_or_init(&bot_id)?;
            Ok(engine.providers.active_selection())
        })
        .await
    }

    /// Returns the resolved bot ID along with its model catalog.
    pub async fn model_catalog(
        &self,
        source_chat_id: Option<&str>,
        bot_id: Option<&str>,
    ) -> CoreResult<(String, ModelCatalog)> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let src_owned = source_chat_id.map(ToString::to_string);
        let bid_owned = bot_id.map(ToString::to_string);
        run_blocking(move || {
            let target_bot =
                runtimes.resolve_model_scope(src_owned.as_deref(), bid_owned.as_deref())?;
            let engine = runtimes.get_or_init(&target_bot)?;
            let catalog = engine.providers.catalog();
            Ok((target_bot, catalog))
        })
        .await
    }

    pub async fn select_model(
        &self,
        input: SelectModelRequest,
        subscribed_chat_ids: &[String],
    ) -> CoreResult<SelectModelResponse> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let subs = subscribed_chat_ids.to_vec();
        run_blocking(move || runtimes.select_model(input, &subs)).await
    }

    pub async fn get_approvals(&self, chat_id: &str) -> CoreResult<ChatApprovalsResponse> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let chat_owned = chat_id.to_string();
        run_blocking(move || {
            let bot_id = runtimes.resolve_bot_id_for_chat(Some(&chat_owned))?;
            let engine = runtimes.get_or_init(&bot_id)?;
            engine.get_approvals(&chat_owned)
        })
        .await
    }

    pub async fn decide_approval(
        &self,
        req: DecideApprovalRequest,
    ) -> CoreResult<DecideApprovalResponse> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        run_blocking(move || {
            let bot_id = runtimes.resolve_bot_id_for_chat(Some(&req.chat_id))?;
            let engine = runtimes.get_or_init(&bot_id)?;
            engine.decide_approval(&req)
        })
        .await
    }

    pub async fn get_permissions(&self, bot_id: Option<&str>) -> CoreResult<PermissionsResponse> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let bid = bot_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_string();
        run_blocking(move || {
            let engine = runtimes.get_or_init(&bid)?;
            Ok(engine.get_permissions())
        })
        .await
    }

    pub async fn set_permission_mode(
        &self,
        req: SetPermissionModeRequest,
    ) -> CoreResult<PermissionsResponse> {
        let runtimes = Arc::clone(&self.inner.runtimes);
        let (engine, perms, prev_mode) = run_blocking(move || {
            let bid = req
                .bot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("main")
                .to_string();
            config::validate_bot_permission_mode(&bid, req.permission_mode)?;
            let engine = runtimes.get_or_init(&bid)?;
            let prev = engine.providers.model_config_snapshot().permission_mode;
            let perms = engine.set_permission_mode(req.permission_mode)?;
            Ok::<_, CoreError>((engine, perms, prev))
        })
        .await?;
        if prev_mode == PermissionMode::Auto && perms.permission_mode == PermissionMode::Ask {
            engine.providers.pool.dispose_all().await;
        }
        Ok(perms)
    }

    pub async fn orca_board(
        &self,
        repo_scope: Option<&str>,
        closed_limit: usize,
    ) -> CoreResult<OrcaBoardResponse> {
        let db = self.inner.db.clone();
        let config_dir = self.inner.config.config_dir.clone();
        let runtimes = Arc::clone(&self.inner.runtimes);
        let scope_owned = repo_scope.map(ToString::to_string);
        run_blocking(move || {
            let main_engine = runtimes.get_or_init("main")?;
            let catalog = main_engine.providers.catalog();
            board::build_orca_board(
                &db,
                &config_dir,
                scope_owned.as_deref(),
                closed_limit,
                Some(catalog),
                &main_engine.secrets,
            )
        })
        .await
    }

    pub async fn orca_item_action(
        &self,
        input: impl Into<OrcaItemActionInput>,
    ) -> CoreResult<OrcaItemActionResponse> {
        let input = input.into();
        let db = self.inner.db.clone();
        let memory_dir = self.inner.config.config_dir.join("memory");
        let runtimes = Arc::clone(&self.inner.runtimes);
        let wakeups = self.inner.wakeups.clone();
        run_blocking(move || {
            let secrets = runtimes.main_secrets();
            let scope_lookup = |bot_id: &str| {
                runtimes
                    .get_or_init(bot_id)
                    .ok()
                    .map(|engine| engine.repositories.clone())
            };
            let res = board::perform_orca_item_action_with_scope(
                &db,
                &input,
                &secrets,
                Some(&scope_lookup),
                Some(memory_dir.as_path()),
            )?;
            let _ = wakeups.send(());
            Ok(res)
        })
        .await
    }

    pub async fn stats(&self, repo_scope: Option<&str>) -> CoreResult<StatsResponse> {
        let db = self.inner.db.clone();
        let scope_owned = repo_scope.map(ToString::to_string);
        run_blocking(move || board::get_stats(&db, scope_owned.as_deref())).await
    }

    pub async fn summary(&self, repo_scope: Option<&str>) -> CoreResult<SummaryResponse> {
        let db = self.inner.db.clone();
        let runtimes = Arc::clone(&self.inner.runtimes);
        let scope_owned = repo_scope.map(ToString::to_string);
        run_blocking(move || {
            let secrets = runtimes.main_secrets();
            board::build_summary(&db, scope_owned.as_deref(), &secrets)
        })
        .await
    }

    pub async fn memory_recall(
        &self,
        repo_slug: &str,
        query: &str,
        limit: usize,
        bot_id: Option<&str>,
    ) -> CoreResult<MemoryRecallResponse> {
        let db = self.inner.db.clone();
        let runtimes = Arc::clone(&self.inner.runtimes);
        let repo_owned = repo_slug.to_string();
        let query_owned = query.to_string();
        let bid_owned = bot_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_string();
        run_blocking(move || {
            let engine = runtimes.get_or_init(&bid_owned)?;
            let hint = repo_owned.trim();
            let canonical_repo = engine.repositories.resolve((!hint.is_empty()).then_some(hint));
            // Deny cross-repo recall when a restricted bot queries an unauthorized repository.
            if !hint.is_empty()
                && canonical_repo.is_none()
                && (engine.repositories.ids.is_some()
                    || repo_id::is_canonical_repo_id(hint)
                    || Path::new(hint).is_absolute())
            {
                return Ok(MemoryRecallResponse {
                    ok: true,
                    repo_slug: hint.to_string(),
                    pitfalls: Vec::new(),
                    user_corrections: Vec::new(),
                    episodes: Vec::new(),
                });
            }
            let access = memory::MemoryAccess {
                bot_id: &engine.bot_id,
                allowed_repo_ids: engine.repositories.ids.as_deref(),
            };
            memory::memory_recall(
                &db,
                &repo_owned,
                canonical_repo.as_deref(),
                &query_owned,
                limit,
                &access,
                &engine.secrets,
            )
        })
        .await
    }

    pub async fn list_runs(
        &self,
        run_id: Option<&str>,
        bot_id: Option<&str>,
        status: Option<&str>,
        limit: usize,
    ) -> CoreResult<ListRunsResponse> {
        let db = self.inner.db.clone();
        let rid = run_id.map(ToString::to_string);
        let bid = bot_id.map(ToString::to_string);
        let st = status.map(ToString::to_string);
        run_blocking(move || {
            board::list_runs(&db, rid.as_deref(), bid.as_deref(), st.as_deref(), limit)
        })
        .await
    }

    pub async fn save_correction(&self, input: CorrectionRequest) -> CoreResult<CorrectionRecord> {
        let db = self.inner.db.clone();
        let runtimes = Arc::clone(&self.inner.runtimes);
        run_blocking(move || {
            let secrets = runtimes.main_secrets();
            db.save_correction(&input, &secrets)
        })
        .await
    }

    pub async fn shutdown(&self) -> CoreResult<()> {
        self.inner.runtimes.shutdown_all().await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use herdr_bot_protocol::{ChatMessage, ModelSelectionPatch};
    use std::time::Duration;

    fn temp_core_config() -> (PathBuf, CoreConfig) {
        let root = std::env::temp_dir().join(format!("herdr-core-e2e-{}", Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();
        let mut env = BTreeMap::new();
        env.insert("HOME".to_string(), root.display().to_string());
        env.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
        env.insert("HERDR_BOT_MODEL".to_string(), "deterministic".to_string());
        let cfg = CoreConfig {
            state_dir,
            config_dir,
            cwd: root.clone(),
            env,
        };
        (root, cfg)
    }

    #[tokio::test]
    async fn core_handle_end_to_end_deterministic_turn_and_model_select() {
        let (root, cfg) = temp_core_config();
        let core = CoreHandle::open(cfg.clone()).await.unwrap();
        let mut wakeups = core.subscribe_wakeups();

        let ensured = core
            .ensure_chat(ChatEnsureRequest {
                chat_id: "c1".to_string(),
                bot_id: Some("main".to_string()),
                scope_repo: Some("herdr-bot".to_string()),
            })
            .await
            .unwrap();
        assert!(ensured.ok);
        assert_eq!(ensured.bot_id, "main");

        let resp = core
            .enqueue_turn(SendChatInput {
                chat_id: "c1".to_string(),
                channel: "herdr_local".to_string(),
                external_thread_id: None,
                message: ChatMessage {
                    client_msg_id: "msg-1".to_string(),
                    text: "hello @repo:herdr-bot".to_string(),
                    scope_space_id: None,
                    scope_repo: Some("herdr-bot".to_string()),
                    context_refs: vec![],
                    model_selection: ModelSelectionPatch {
                        provider: Some("deterministic".to_string()),
                        model: None,
                        effort: None,
                    },
                },
            })
            .await
            .unwrap();
        assert!(resp.ok);
        assert_eq!(resp.duplicate, Some(false));

        // Duplicate submission with identical text returns duplicate=true.
        let dup = core
            .enqueue_turn(SendChatInput {
                chat_id: "c1".to_string(),
                channel: "herdr_local".to_string(),
                external_thread_id: None,
                message: ChatMessage {
                    client_msg_id: "msg-1".to_string(),
                    text: "hello @repo:herdr-bot".to_string(),
                    scope_space_id: None,
                    scope_repo: Some("herdr-bot".to_string()),
                    context_refs: vec![],
                    model_selection: ModelSelectionPatch {
                        provider: Some("deterministic".to_string()),
                        model: None,
                        effort: None,
                    },
                },
            })
            .await
            .unwrap();
        assert_eq!(dup.duplicate, Some(true));
        assert_eq!(dup.turn_id, resp.turn_id);

        // Wait for turn_done via wakeup notifications.
        let mut done_found = false;
        for _ in 0..30 {
            let page = core.list_events(Some("c1"), 0, 50).await.unwrap();
            if page.events.iter().any(|e| e.kind == "turn_done") {
                done_found = true;
                break;
            }
            let _ = tokio::time::timeout(Duration::from_millis(100), wakeups.recv()).await;
        }
        assert!(done_found, "turn_done event should be persisted");

        let snap = core.read_turn_snapshot("c1", 6).await.unwrap();
        assert_eq!(snap.turns.len(), 1);
        assert_eq!(snap.turns[0].status, "succeeded");
        assert!(
            snap.turns[0]
                .reply_md
                .as_deref()
                .unwrap_or("")
                .contains("Understood: hello @repo:herdr-bot [context: repo:herdr-bot]")
        );

        // Model select updates bot.toml preserving comments and broadcasts system_notice to other chats.
        let bot_toml_path = cfg.config_dir.join("bots/main/bot.toml");
        let orig = fs::read_to_string(&bot_toml_path).unwrap();
        fs::write(&bot_toml_path, format!("# Keep my comment\n{orig}")).unwrap();

        let sel = core
            .select_model(
                SelectModelRequest {
                    patch: ModelSelectionPatch {
                        provider: Some("codex".to_string()),
                        model: Some("gpt-5.4".to_string()),
                        effort: Some("high".to_string()),
                    },
                    source_chat_id: Some("c1".to_string()),
                    bot_id: None,
                },
                &["c1".to_string(), "c2".to_string()],
            )
            .await
            .unwrap();
        assert!(sel.ok);
        assert_eq!(sel.active.as_ref().unwrap().provider, "codex");
        let after_toml = fs::read_to_string(&bot_toml_path).unwrap();
        assert!(after_toml.contains("# Keep my comment"));
        assert!(after_toml.contains("provider = \"codex\""));

        let c2_events = core.list_events(Some("c2"), 0, 20).await.unwrap();
        assert!(
            c2_events.events.iter().any(|e| e.kind == "system_notice"),
            "other subscribed chat should get system_notice"
        );

        // Save correction & shutdown cleanly.
        let corr = core
            .save_correction(CorrectionRequest {
                chat_id: Some("c1".to_string()),
                turn_id: resp.turn_id,
                message_id: None,
                quoted_text: "hello".to_string(),
                note: Some("prefer concise".to_string()),
                repo_slug: Some("herdr-bot".to_string()),
                source_range: None,
            })
            .await
            .unwrap();
        assert_eq!(corr.chat_id, "c1");

        core.shutdown().await.unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn core_handle_startup_recovers_orphan_user_turns_only() {
        let (root, cfg) = temp_core_config();
        // Pre-populate DB with one orphan user turn and one orphan run_summary turn.
        let db = DbHandle::open(&cfg.state_dir.join("botd.sqlite")).unwrap();
        let (_, user_turn, _) = db
            .submit_turn(
                crate::db::EnsureChatParams {
                    chat_id: "orphan-chat",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                "m-orphan-user",
                "still running",
                "user",
                &[],
            )
            .unwrap();
        let (_, summary_turn, _) = db
            .submit_turn(
                crate::db::EnsureChatParams {
                    chat_id: "orphan-chat",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                "m-orphan-summary",
                "[run:r1 summary]",
                "run_summary",
                &[],
            )
            .unwrap();
        drop(db);

        let core = CoreHandle::open(cfg.clone()).await.unwrap();
        let snap = core.read_turn_snapshot("orphan-chat", 10).await.unwrap();
        let u = snap
            .turns
            .iter()
            .find(|t| t.turn_id == user_turn.turn_id)
            .unwrap();
        let s = snap
            .turns
            .iter()
            .find(|t| t.turn_id == summary_turn.turn_id)
            .unwrap();
        assert_eq!(u.status, "interrupted");
        assert_eq!(s.status, "queued");

        let events = core.list_events(Some("orphan-chat"), 0, 20).await.unwrap();
        assert!(
            events
                .events
                .iter()
                .any(|e| e.kind == "turn_done" && e.turn_id.as_deref() == Some(&user_turn.turn_id))
        );

        core.shutdown().await.unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn core_handle_mock_codex_reuses_session_and_emits_session_state_and_tool_kind() {
        let (root, mut cfg) = temp_core_config();
        cfg.env.remove("HERDR_BOT_MODEL");

        let bin = root.join("mock-codex-e2e.py");
        let script = r#"#!/usr/bin/env python3
import json, os, sys
pid = os.getpid()
turn_no = 0
tid_prefix = f"thr_{pid}"
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method", "")
    req_id = msg.get("id")
    if method == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {}}) + "\n")
    elif method == "initialized":
        continue
    elif method == "thread/start":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"thread": {"id": tid_prefix}, "model": "gpt-test"}}) + "\n")
    elif method == "turn/start":
        turn_no += 1
        tid = f"t_{turn_no}"
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"turn": {"id": tid}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/started", "params": {"threadId": tid_prefix, "turnId": tid, "item": {"id": f"r{turn_no}", "type": "reasoning"}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/reasoning/summaryTextDelta", "params": {"threadId": tid_prefix, "turnId": tid, "itemId": f"r{turn_no}", "summaryIndex": 0, "delta": "Plan "}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/completed", "params": {"threadId": tid_prefix, "turnId": tid, "item": {"id": f"r{turn_no}", "type": "reasoning", "summary": ["Plan ok"]}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/started", "params": {"threadId": tid_prefix, "turnId": tid, "item": {"id": f"c{turn_no}", "type": "commandExecution", "command": ["ls"], "status": "in_progress"}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/completed", "params": {"threadId": tid_prefix, "turnId": tid, "item": {"id": f"c{turn_no}", "type": "commandExecution", "command": ["ls"], "status": "completed", "exitCode": 0}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"threadId": tid_prefix, "turnId": tid, "delta": f"reply-{pid}-{turn_no}"}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": tid_prefix, "turnId": tid, "turn": {"id": tid, "status": "completed"}}}) + "\n")
    sys.stdout.flush()
"#;
        fs::write(&bin, script).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();

        let main_bot_dir = cfg.config_dir.join("bots/main");
        fs::create_dir_all(&main_bot_dir).unwrap();
        fs::write(
            main_bot_dir.join("bot.toml"),
            format!(
                "allow_shell_launcher = false\n\n[model]\nprovider = \"codex\"\nmodel = \"gpt-test\"\n\n[agents.codex]\ncommand = \"{}\"\nprotocol = \"codex\"\n",
                bin.display()
            ),
        )
        .unwrap();

        let core = CoreHandle::open(cfg.clone()).await.unwrap();
        let mut wakeups = core.subscribe_wakeups();

        for (i, msg_id) in [(1usize, "cm-1"), (2usize, "cm-2")] {
            core.enqueue_turn(SendChatInput {
                chat_id: "codex-chat".to_string(),
                channel: "herdr_local".to_string(),
                external_thread_id: None,
                message: ChatMessage {
                    client_msg_id: msg_id.to_string(),
                    text: format!("ping {i}"),
                    scope_space_id: None,
                    scope_repo: None,
                    context_refs: vec![],
                    model_selection: ModelSelectionPatch::default(),
                },
            })
            .await
            .unwrap();

            for _ in 0..40 {
                let snap = core.read_turn_snapshot("codex-chat", 10).await.unwrap();
                if snap.turns.len() == i && snap.turns[i - 1].status == "succeeded" {
                    break;
                }
                let _ = tokio::time::timeout(Duration::from_millis(100), wakeups.recv()).await;
            }
        }

        let snap = core.read_turn_snapshot("codex-chat", 10).await.unwrap();
        assert_eq!(snap.turns.len(), 2);
        let r1 = snap.turns[0].reply_md.as_deref().unwrap();
        let r2 = snap.turns[1].reply_md.as_deref().unwrap();
        // Both turns must share the exact same mock-codex PID and increment turn_no 1 -> 2.
        let pid1 = r1.split('-').nth(1).unwrap();
        let pid2 = r2.split('-').nth(1).unwrap();
        assert_eq!(pid1, pid2, "turn 2 must reuse turn 1 codex PID");
        assert!(r1.ends_with("-1"));
        assert!(r2.ends_with("-2"));

        let page = core.list_events(Some("codex-chat"), 0, 200).await.unwrap();
        assert!(page.events.iter().any(|e| {
            e.kind == "turn_status" && e.payload.get("session_state").and_then(|v| v.as_str()) == Some("cold_start")
        }));
        assert!(page.events.iter().any(|e| {
            e.kind == "turn_status"
                && e.payload.get("session_state").and_then(|v| v.as_str()) == Some("reused")
                && e.payload.get("session_reused").and_then(|v| v.as_bool()) == Some(true)
        }));
        assert!(page.events.iter().any(|e| {
            e.kind == "tool_event"
                && e.payload.get("tool_kind").and_then(|v| v.as_str()) == Some("command_execution")
        }));
        let thinking_turn1: String = page
            .events
            .iter()
            .filter(|e| {
                e.kind == "thinking_delta" && e.turn_id.as_deref() == Some(&snap.turns[0].turn_id)
            })
            .filter_map(|e| e.payload.get("text").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(thinking_turn1, "Plan ok");

        core.shutdown().await.unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn core_handle_open_reconciles_pending_memory_write_journal_on_startup() {
        use std::process::Command;

        let (root, cfg) = temp_core_config();
        let db_path = cfg.state_dir.join("botd.sqlite");
        let db = DbHandle::open(&db_path).unwrap();
        let db_id = db.database_identity();
        drop(db);

        let mem_dir = cfg.config_dir.join("memory");
        fs::create_dir_all(&mem_dir).unwrap();
        let run_git = |args: &[&str]| -> String {
            let out = Command::new("git")
                .args([
                    "-C",
                    &mem_dir.to_string_lossy(),
                    "-c",
                    "user.name=Herdr Bot",
                    "-c",
                    "user.email=herdr-bot@localhost",
                    "-c",
                    "commit.gpgSign=false",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap()
        };

        // 1. Create baseline commit in memory Git repo.
        run_git(&["init", "-q"]);
        let original_memory = "# MEMORY\nORIGINAL_BASELINE\n";
        fs::write(mem_dir.join("MEMORY.md"), original_memory).unwrap();
        run_git(&["add", "MEMORY.md"]);
        run_git(&["commit", "-q", "-m", "baseline"]);
        let pre_head = run_git(&["rev-parse", "HEAD"]).trim().to_string();
        let pre_index = run_git(&["ls-files", "--stage", "-z", "--", "MEMORY.md"]);

        // 2. Simulate a crashed publication: Git commit + write journal exist,
        //    but SQLite NEVER committed the `memory_write:<hash>` cursor!
        let journal_id = Uuid::new_v4().to_string();
        let journal = serde_json::json!({
            "id": journal_id,
            "database": db_id,
            "pre_head": pre_head,
            "index": pre_index,
            "files": [{ "path": "MEMORY.md", "before": original_memory }],
        });
        fs::write(
            mem_dir.join(".git").join("herdr-memory-write.json"),
            serde_json::to_vec(&journal).unwrap(),
        )
        .unwrap();
        fs::write(mem_dir.join("MEMORY.md"), "# MEMORY\nUNCOMMITTED_CRASH\n").unwrap();
        run_git(&[
            "commit",
            "-q",
            "--only",
            "-m",
            "memory: crashed adopt",
            "-m",
            &format!("Herdr-Memory-Publication: {journal_id}"),
            "--",
            "MEMORY.md",
        ]);
        let crashed_head = run_git(&["rev-parse", "HEAD"]).trim().to_string();
        assert_ne!(crashed_head, pre_head);

        // 3. Opening CoreHandle must automatically reconcile the pending journal on startup!
        let core = CoreHandle::open(cfg.clone()).await.unwrap();
        let recovered_head = run_git(&["rev-parse", "HEAD"]).trim().to_string();
        assert_eq!(
            recovered_head, pre_head,
            "CoreHandle::open must roll back orphaned Git publication commit to pre_head"
        );
        assert_eq!(
            fs::read_to_string(mem_dir.join("MEMORY.md")).unwrap(),
            original_memory,
            "MEMORY.md must be restored to pre-crash content"
        );
        assert!(
            !mem_dir.join(".git").join("herdr-memory-write.json").exists(),
            "write journal must be removed after reconciliation"
        );
        assert!(
            !mem_dir.join(".memory-git.lock").exists(),
            "memory lock must be released after startup recovery"
        );

        core.shutdown().await.unwrap();
        let _ = fs::remove_dir_all(&root);
    }
}
