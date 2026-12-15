use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use herdr_bot_protocol::{
    CancelChatResponse, ContextRef, ContextRefKind, ModelCatalog, ModelCatalogProvider,
    ModelSelection, ModelSelectionPatch, SelectModelRequest, SelectModelResponse, SendChatInput,
    SendChatResponse,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify, broadcast, mpsc};

use crate::adapters::{ModelStreamChunk, ModelStreamRequest, carbon_env_overrides};
use crate::agents::{
    BUILTIN_CLI_AGENT_IDS, DiscoverAgentsOptions, HerdrAgentDiscoveryResult, ResolvedCliLaunch,
    discover_herdr_agents,
};
use crate::config::{
    BotAgentLaunchConfig, BotConfig, BotDescriptor, ModelConfig, bot_cli_environment,
    collect_runtime_secrets, describe_bot, find_bot_directory, is_valid_bot_id, load_bot_config,
    merge_model_selection_patch, read_bot_file, resolve_gateway_config, resolve_model_config,
    write_model_selection,
};
use crate::db::{ChatRow, DbHandle, EnsureChatParams, now_ms};
use crate::effort::{
    is_valid_provider, normalize_effort_input, normalize_provider_id, resolve_effective_effort,
    supported_efforts_for_provider,
};
use crate::memory::{MemorySearchHit, search_memory_in};
use crate::pool::{
    CancelToken, DEFAULT_INTERRUPT_GRACE_MS, DEFAULT_MAX_SESSIONS, PersistentCliPool,
    PersistentSessionSpec, PersistentSpecKind, StreamError, run_gemini_oneshot,
};
use crate::redact::{redact_text, sha256_hex};
use crate::{CoreConfig, CoreError, CoreResult};

const THINKING_BATCH_MS: u64 = 90;

#[derive(Debug, Clone)]
pub struct FrozenPrefixSnapshot {
    pub epoch: i64,
    pub content: String,
    pub hash: String,
}

fn provider_label_and_models(id: &str) -> (&'static str, &'static [&'static str]) {
    match id {
        "auto" => ("Auto (网关优先)", &[]),
        "gateway" => ("Gateway API", &[]),
        "claude" => ("Claude Code", &["sonnet", "opus", "haiku"]),
        "claude-carbon" => ("Claude Carbon", &["sonnet", "opus", "haiku"]),
        "codex" => ("Codex", &["gpt-5.4", "o3"]),
        "agy" => (
            "Antigravity",
            &[
                "gemini-4-neon-high",
                "claude-sonnet-5-5-medium",
                "claude-opus-5-5-high",
            ],
        ),
        "gemini" => ("Gemini CLI", &["gemini-2.5-pro", "gemini-2.5-flash"]),
        "deterministic" => ("Deterministic", &[]),
        _ => ("Custom", &[]),
    }
}

fn short_hash(value: &str) -> String {
    let full = sha256_hex(value.as_bytes());
    full.chars().take(16).collect()
}

fn compute_permission_scope_hash(desc: &BotDescriptor) -> String {
    let allowed_repos: Option<Vec<String>> = desc
        .allowed_repos
        .as_ref()
        .map(|list| list.iter().map(|p| p.display().to_string()).collect());
    let v = json!({
        "botId": desc.bot_id,
        "home": desc.home.display().to_string(),
        "allowedRepos": allowed_repos,
        "allowedTools": desc.allowed_tools,
        "canDelegateTo": desc.can_delegate_to,
    });
    short_hash(&v.to_string())
}

fn compute_mcp_config_hash(mcp_path: Option<&Path>) -> String {
    let Some(path) = mcp_path else {
        return String::new();
    };
    if !path.exists() {
        return String::new();
    }
    match fs::read_to_string(path) {
        Ok(content) => short_hash(&format!("{}\0{content}", path.display())),
        Err(_) => short_hash(&path.display().to_string()),
    }
}

fn cli_engine(id: &str, launch: Option<&ResolvedCliLaunch>) -> String {
    if id == "claude-carbon" && launch.map(|l| l.protocol.as_str()) == Some("claude") {
        return "claude-carbon".to_string();
    }
    launch
        .map(|l| l.protocol.clone())
        .unwrap_or_else(|| id.to_string())
}

fn resolve_home_dir(env: &BTreeMap<String, String>) -> PathBuf {
    env.get("HOME")
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/"))
}

pub struct ProviderRegistry {
    pub bot_id: String,
    pub cwd: PathBuf,
    home_dir: PathBuf,
    base_env: BTreeMap<String, String>,
    pub secrets: Vec<String>,
    bot_agents: BTreeMap<String, BotAgentLaunchConfig>,
    allow_shell_launcher: bool,
    strict_mcp: bool,
    mcp_config_path: Option<PathBuf>,
    permission_scope_hash: String,
    timeout_ms: u64,
    gateway_configured: bool,
    gateway_models: Vec<String>,
    pub pool: PersistentCliPool,
    model_state: StdMutex<ModelConfig>,
}

impl ProviderRegistry {
    pub fn from_bot_config(
        core: &CoreConfig,
        bot_cfg: &BotConfig,
        desc: &BotDescriptor,
    ) -> CoreResult<Self> {
        let cli_env_map = bot_cli_environment(bot_cfg, &core.env);
        let base_env: BTreeMap<String, String> = cli_env_map.into_iter().collect();
        let secrets = collect_runtime_secrets(bot_cfg, &core.env);
        let initial_model =
            resolve_model_config(bot_cfg.bot.model.clone(), &core.env, &bot_cfg.bot_id)?;
        let idle_ttl = Duration::from_millis(initial_model.session_idle_ms);
        let pool = PersistentCliPool::new(
            idle_ttl,
            DEFAULT_MAX_SESSIONS,
            Duration::from_millis(DEFAULT_INTERRUPT_GRACE_MS),
        );
        let mcp_candidate = bot_cfg.bot_dir.join("mcp.json");
        let mcp_config_path = mcp_candidate.exists().then_some(mcp_candidate);
        let resolved_gateway =
            resolve_gateway_config(&bot_cfg.bot.gateway, &core.env, &bot_cfg.bot_id);
        let gateway_configured = resolved_gateway.is_some();
        let gateway_models = resolved_gateway
            .map(|g| g.models)
            .unwrap_or_default();
        let home_dir = resolve_home_dir(&core.env);
        let allow_shell_launcher =
            bot_cfg.bot_id == "main" && bot_cfg.bot.allow_shell_launcher.unwrap_or(true);

        Ok(Self {
            bot_id: bot_cfg.bot_id.clone(),
            cwd: core.cwd.clone(),
            home_dir,
            base_env,
            secrets,
            bot_agents: bot_cfg.bot.agents.clone(),
            allow_shell_launcher,
            strict_mcp: initial_model.strict_mcp,
            mcp_config_path,
            permission_scope_hash: compute_permission_scope_hash(desc),
            timeout_ms: initial_model.timeout_ms,
            gateway_configured,
            gateway_models,
            pool,
            model_state: StdMutex::new(initial_model),
        })
    }

    pub fn model_config_snapshot(&self) -> ModelConfig {
        self.model_state
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn active_selection(&self) -> ModelSelection {
        let cfg = self.model_config_snapshot();
        ModelSelection {
            provider: cfg.provider,
            model: cfg.model,
            effort: cfg.effort,
        }
    }

    pub fn discover(&self) -> HerdrAgentDiscoveryResult {
        let path_env = self
            .base_env
            .get("PATH")
            .map(String::as_str)
            .unwrap_or("");
        let zdotdir = self.base_env.get("ZDOTDIR").map(Path::new);
        let herdr_app_home = self
            .base_env
            .get("HERDR_APP_HOME")
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        discover_herdr_agents(&DiscoverAgentsOptions {
            bot_id: &self.bot_id,
            home_dir: &self.home_dir,
            herdr_app_home,
            path_env,
            zdotdir,
            bot_agents: &self.bot_agents,
            allow_shell_launcher: self.allow_shell_launcher,
            shell_probe_timeout: Duration::from_millis(1500),
            disable_cache: false,
        })
    }

    pub fn catalog(&self) -> ModelCatalog {
        let active = self.active_selection();
        let discovery = self.discover();
        let mut providers = Vec::new();

        let all_ids = [
            "auto",
            "gateway",
            "claude",
            "claude-carbon",
            "codex",
            "agy",
            "gemini",
            "deterministic",
        ];

        for id in all_ids {
            let (default_label, default_models) = provider_label_and_models(id);
            let mut label = default_label.to_string();
            let mut models: Vec<String> = default_models.iter().map(|s| (*s).to_string()).collect();

            let (installed, launch_source, display_target) = match id {
                "auto" => {
                    let any_cli = BUILTIN_CLI_AGENT_IDS
                        .iter()
                        .any(|cid| discovery.launches.contains_key(*cid));
                    (self.gateway_configured || any_cli, None, None)
                }
                "gateway" => {
                    for m in &self.gateway_models {
                        if !models.iter().any(|x| x == m) {
                            models.push(m.clone());
                        }
                    }
                    (self.gateway_configured, None, None)
                }
                "deterministic" => (true, None, None),
                _ => match discovery.launches.get(id) {
                    Some(launch) => {
                        if let Some(ref custom_label) = launch.label {
                            label = custom_label.clone();
                        }
                        if let Some(ref custom_models) = launch.models {
                            for m in custom_models.iter().rev() {
                                if !models.iter().any(|x| x == m) {
                                    models.insert(0, m.clone());
                                }
                            }
                        }
                        (
                            true,
                            Some(launch.source.clone()),
                            Some(launch.display_target.clone()),
                        )
                    }
                    None => (false, None, None),
                },
            };

            if active.provider == id
                && !active.model.is_empty()
                && !models.iter().any(|x| x == &active.model)
            {
                models.insert(0, active.model.clone());
            }

            let supported_efforts = supported_efforts_for_provider(id);

            providers.push(ModelCatalogProvider {
                id: id.to_string(),
                label,
                installed,
                models,
                supported_efforts,
                launch_source,
                display_target,
            });
        }

        let effective_effort = Some(resolve_effective_effort(&active.provider, &active.effort));
        ModelCatalog {
            active,
            effective_effort,
            providers,
            herdr_unintegrated: discovery.herdr_extras,
        }
    }

    pub fn update_selection(
        &self,
        next_sel: ModelSelection,
        next_by_agent: BTreeMap<String, String>,
    ) -> CoreResult<ModelSelection> {
        let mut guard = self
            .model_state
            .lock()
            .map_err(|_| CoreError::Internal("model_state mutex poisoned".to_string()))?;
        guard.provider = next_sel.provider.clone();
        guard.model = next_sel.model.clone();
        guard.effort = next_sel.effort.clone();
        guard.by_agent = next_by_agent;
        Ok(next_sel)
    }

    pub fn resolve_turn_selection(
        &self,
        override_patch: &ModelSelectionPatch,
    ) -> CoreResult<(String, String, String, u64)> {
        let base = self.model_config_snapshot();

        let provider_raw = override_patch
            .provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut provider = match provider_raw {
            Some(p) => {
                let norm = normalize_provider_id(p);
                if !is_valid_provider(&norm) {
                    return Err(CoreError::InvalidInput(format!("Unsupported provider: {p}")));
                }
                norm
            }
            None => base.provider.clone(),
        };

        let model = match override_patch.model.as_deref().map(str::trim) {
            Some(m) => m.to_string(),
            None if provider == base.provider => base.model.clone(),
            None => base.by_agent.get(&provider).cloned().unwrap_or_default(),
        };

        let effort = match override_patch.effort.as_deref() {
            Some(e) => normalize_effort_input(e)
                .ok_or_else(|| CoreError::InvalidInput(format!("Invalid effort: {e}")))?,
            None => base.effort.clone(),
        };

        if provider == "auto" {
            let discovery = self.discover();
            if let Some(first_cli) = BUILTIN_CLI_AGENT_IDS
                .iter()
                .find(|cid| discovery.launches.contains_key(**cid))
            {
                provider = (*first_cli).to_string();
            } else if self.gateway_configured {
                return Err(CoreError::Unavailable {
                    code: "gateway_unavailable",
                    message: "Gateway HTTP provider is not yet enabled in Rust Phase 2a"
                        .to_string(),
                });
            } else {
                return Err(CoreError::Unavailable {
                    code: "no_provider_available",
                    message: "No installed CLI model provider found for auto mode".to_string(),
                });
            }
        }

        Ok((provider, model, effort, self.timeout_ms))
    }

    fn build_persistent_spec(
        &self,
        provider: &str,
        model: &str,
        effort: &str,
        frozen_prefix: &str,
        prefix_hash: &str,
    ) -> CoreResult<Option<PersistentSessionSpec>> {
        if !matches!(provider, "codex" | "claude" | "claude-carbon" | "agy") {
            return Ok(None);
        }
        let discovery = self.discover();
        let Some(launch) = discovery.launches.get(provider) else {
            return Err(CoreError::Unavailable {
                code: "provider_not_installed",
                message: format!("CLI provider '{provider}' is not installed"),
            });
        };

        let engine = cli_engine(provider, Some(launch));
        let mut env = self.base_env.clone();
        for (k, v) in &launch.env_overrides {
            env.insert(k.clone(), v.clone());
        }
        if engine == "claude-carbon" {
            for (k, v) in carbon_env_overrides(&env) {
                env.insert(k, v);
            }
        }

        let extra_args: Vec<String> = Vec::new();

        let kind = match engine.as_str() {
            "codex" => PersistentSpecKind::CodexAppServer {
                frozen_prefix: frozen_prefix.to_string(),
            },
            "claude" | "claude-carbon" => PersistentSpecKind::ClaudeStream {
                strict_mcp: self.strict_mcp,
                mcp_config_path: self.mcp_config_path.clone(),
                extra_args,
                frozen_prefix: frozen_prefix.to_string(),
            },
            "agy" => PersistentSpecKind::AgyStream { extra_args },
            _ => return Ok(None),
        };

        let mcp_hash = compute_mcp_config_hash(self.mcp_config_path.as_deref());
        Ok(Some(PersistentSessionSpec {
            bot_id: self.bot_id.clone(),
            provider: provider.to_string(),
            key: engine,
            binary: launch.command.clone(),
            argv_prefix: launch.argv_prefix.clone(),
            launch_signature: launch.launch_signature.clone(),
            cwd: self.cwd.clone(),
            env,
            secrets: self.secrets.clone(),
            model: model.to_string(),
            effort: effort.to_string(),
            prefix_hash: prefix_hash.to_string(),
            mcp_config_hash: mcp_hash,
            permission_scope_hash: self.permission_scope_hash.clone(),
            kind,
        }))
    }

    pub async fn warm_chat(&self, chat_id: &str, frozen_prefix: &str, prefix_hash: &str) {
        let Ok((provider, model, effort, _)) =
            self.resolve_turn_selection(&ModelSelectionPatch::default())
        else {
            return;
        };
        if let Ok(Some(spec)) =
            self.build_persistent_spec(&provider, &model, &effort, frozen_prefix, prefix_hash)
        {
            self.pool.warm(chat_id, spec, true).await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn stream_turn<F>(
        &self,
        provider: &str,
        model: &str,
        effort: &str,
        request: &ModelStreamRequest,
        context_refs: &[ContextRef],
        cancel: &CancelToken,
        mut on_chunk: F,
    ) -> Result<(), StreamError>
    where
        F: FnMut(ModelStreamChunk),
    {
        match provider {
            "deterministic" => {
                on_chunk(ModelStreamChunk::SessionStatus {
                    state: "stateless".to_string(),
                    reused: Some(false),
                    reason: Some("deterministic".to_string()),
                });
                if cancel.is_cancelled() {
                    return Err(StreamError::Cancelled);
                }
                let mut reply = format!("Understood: {}", request.user_text);
                if !context_refs.is_empty() {
                    let refs_str = context_refs
                        .iter()
                        .map(|r| {
                            let k = match r.kind {
                                ContextRefKind::Space => "space",
                                ContextRefKind::Agent => "agent",
                                ContextRefKind::Repo => "repo",
                                ContextRefKind::Terminal => "terminal",
                            };
                            format!("{k}:{}", r.id)
                        })
                        .collect::<Vec<_>>()
                        .join(", ");
                    reply.push_str(&format!(" [context: {refs_str}]"));
                }
                on_chunk(ModelStreamChunk::Delta { text: reply });
                Ok(())
            }
            "gateway" => Err(StreamError::Failed(
                "gateway_unavailable: Gateway HTTP provider is not yet enabled in Rust Phase 2a"
                    .to_string(),
            )),
            "gemini" => {
                let discovery = self.discover();
                let Some(launch) = discovery.launches.get("gemini") else {
                    return Err(StreamError::Failed(
                        "gemini: CLI is not installed".to_string(),
                    ));
                };
                let mut env = self.base_env.clone();
                for (k, v) in &launch.env_overrides {
                    env.insert(k.clone(), v.clone());
                }
                run_gemini_oneshot(
                    &launch.command,
                    &launch.argv_prefix,
                    model,
                    &[],
                    &self.cwd,
                    &self.bot_id,
                    &env,
                    &self.secrets,
                    request,
                    cancel,
                    on_chunk,
                )
                .await
            }
            "codex" | "claude" | "claude-carbon" | "agy" => {
                let spec = self
                    .build_persistent_spec(
                        provider,
                        model,
                        effort,
                        &request.frozen_prefix,
                        &request.frozen_prefix_hash,
                    )
                    .map_err(|e| StreamError::Failed(e.to_string()))?
                    .ok_or_else(|| {
                        StreamError::Failed(format!("Unsupported CLI provider: {provider}"))
                    })?;
                self.pool.stream(&spec, request, cancel, on_chunk).await
            }
            other => Err(StreamError::Failed(format!(
                "Unsupported model provider: {other}"
            ))),
        }
    }
}

/// Parses `@(space|agent|repo|terminal):<id>` references from message text.
pub fn parse_mention_refs(text: &str) -> Vec<ContextRef> {
    let mut refs = Vec::new();
    let mut seen = HashSet::new();
    let bytes = text.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'@' {
            let rest = &text[i + 1..];
            let matched_kind = if let Some(after) = rest.strip_prefix("space:") {
                Some((ContextRefKind::Space, "space", after))
            } else if let Some(after) = rest.strip_prefix("agent:") {
                Some((ContextRefKind::Agent, "agent", after))
            } else if let Some(after) = rest.strip_prefix("repo:") {
                Some((ContextRefKind::Repo, "repo", after))
            } else {
                rest.strip_prefix("terminal:")
                    .map(|after| (ContextRefKind::Terminal, "terminal", after))
            };

            if let Some((kind, kind_str, after)) = matched_kind {
                let id_len = after
                    .bytes()
                    .take_while(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b':' | b'-')
                    })
                    .count();
                if id_len > 0 {
                    let id = &after[..id_len];
                    let dedup_key = format!("{kind_str}:{id}");
                    if seen.insert(dedup_key.clone()) {
                        refs.push(ContextRef {
                            kind,
                            id: id.to_string(),
                            label: Some(format!("@{dedup_key}")),
                            cwd: None,
                            branch: None,
                        });
                    }
                    i += 1 + kind_str.len() + 1 + id_len;
                    continue;
                }
            }
        }
        i += 1;
    }

    refs
}

pub fn merge_context_refs(explicit: &[ContextRef], parsed: &[ContextRef]) -> Vec<ContextRef> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for r in explicit.iter().chain(parsed.iter()) {
        if seen.insert((r.kind as u8, r.id.clone())) {
            out.push(r.clone());
        }
    }
    out
}

fn build_frozen_prefix_text(soul: &str, memory: &str, user: &str, epoch: i64) -> String {
    format!(
        "=== SOUL (FIXED) ===\n{}\n\n=== MEMORY SNAPSHOT (EPOCH {}, FROZEN) ===\n{}\n\n=== USER PROFILE (FIXED) ===\n{}",
        soul.trim(),
        epoch,
        memory.trim(),
        user.trim()
    )
}

fn build_dynamic_context_text(context_refs: &[ContextRef], memories: &[MemorySearchHit]) -> String {
    let mut sections = Vec::new();
    if !context_refs.is_empty() {
        let mut lines = vec!["### Referenced Context".to_string()];
        for r in context_refs {
            let k = match r.kind {
                ContextRefKind::Space => "space",
                ContextRefKind::Agent => "agent",
                ContextRefKind::Repo => "repo",
                ContextRefKind::Terminal => "terminal",
            };
            let mut extras = Vec::new();
            if let Some(ref cwd) = r.cwd {
                extras.push(format!("cwd={cwd}"));
            }
            if let Some(ref br) = r.branch {
                extras.push(format!("branch={br}"));
            }
            if extras.is_empty() {
                lines.push(format!("- @{k}:{}", r.id));
            } else {
                lines.push(format!("- @{k}:{} ({})", r.id, extras.join(", ")));
            }
        }
        sections.push(lines.join("\n"));
    }
    if !memories.is_empty() {
        let mut lines = vec!["### Recalled Memory".to_string()];
        for m in memories {
            lines.push(format!(
                "- [{}] {} ({}): {}",
                m.verified_level, m.title, m.episode_id, m.summary_md
            ));
        }
        sections.push(lines.join("\n"));
    }
    sections.join("\n\n")
}

struct ActiveTurnHandle {
    chat_id: String,
    turn_id: String,
    cancel: CancelToken,
    user_cancelled: Arc<AtomicBool>,
    done: Arc<Notify>,
    finished: Arc<AtomicBool>,
}

pub struct BrainEngine {
    pub bot_id: String,
    pub bot_dir: PathBuf,
    memory_dir: PathBuf,
    db: DbHandle,
    pub providers: Arc<ProviderRegistry>,
    wakeups: broadcast::Sender<()>,
    pub secrets: Vec<String>,
    pub allowed_repo_slugs: Option<Vec<String>>,
    frozen_prefix_cache: StdMutex<HashMap<String, FrozenPrefixSnapshot>>,
    chat_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    active_turns: Mutex<HashMap<String, Arc<ActiveTurnHandle>>>,
    closing: AtomicBool,
}

impl BrainEngine {
    pub fn new(
        core: &CoreConfig,
        bot_cfg: &BotConfig,
        desc: &BotDescriptor,
        db: DbHandle,
        wakeups: broadcast::Sender<()>,
    ) -> CoreResult<Arc<Self>> {
        let providers = Arc::new(ProviderRegistry::from_bot_config(core, bot_cfg, desc)?);
        let secrets = providers.secrets.clone();
        let allowed_repo_slugs = desc.allowed_repos.as_ref().map(|paths| {
            paths
                .iter()
                .filter_map(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .map(ToString::to_string)
                })
                .collect()
        });

        Ok(Arc::new(Self {
            bot_id: bot_cfg.bot_id.clone(),
            bot_dir: bot_cfg.bot_dir.clone(),
            memory_dir: bot_cfg.memory_dir.clone(),
            db,
            providers,
            wakeups,
            secrets,
            allowed_repo_slugs,
            frozen_prefix_cache: StdMutex::new(HashMap::new()),
            chat_locks: Mutex::new(HashMap::new()),
            active_turns: Mutex::new(HashMap::new()),
            closing: AtomicBool::new(false),
        }))
    }

    pub fn notify_wakeups(&self) {
        let _ = self.wakeups.send(());
    }

    pub fn get_frozen_prefix(&self, chat: &ChatRow) -> FrozenPrefixSnapshot {
        let cache_key = format!("{}:{}:{}", chat.bot_id, chat.chat_id, chat.frozen_memory_epoch);
        if let Ok(cache) = self.frozen_prefix_cache.lock()
            && let Some(snap) = cache.get(&cache_key)
        {
            return snap.clone();
        }

        let soul = read_bot_file(&self.bot_dir.join("SOUL.md"))
            .ok()
            .flatten()
            .unwrap_or_default();
        let memory = read_bot_file(&self.bot_dir.join("MEMORY.md"))
            .ok()
            .flatten()
            .unwrap_or_default();
        let user = read_bot_file(&self.memory_dir.join("USER.md"))
            .ok()
            .flatten()
            .unwrap_or_default();
        let content = build_frozen_prefix_text(&soul, &memory, &user, chat.frozen_memory_epoch);
        let hash = sha256_hex(content.as_bytes());
        let snap = FrozenPrefixSnapshot {
            epoch: chat.frozen_memory_epoch,
            content,
            hash,
        };
        if let Ok(mut cache) = self.frozen_prefix_cache.lock() {
            cache.insert(cache_key, snap.clone());
        }
        snap
    }

    async fn chat_lock(&self, chat_id: &str) -> Arc<Mutex<()>> {
        let mut map = self.chat_locks.lock().await;
        Arc::clone(
            map.entry(chat_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    pub async fn warm_chat(&self, chat_id: &str) -> CoreResult<()> {
        let chat = self.db.ensure_chat(
            EnsureChatParams {
                chat_id,
                bot_id: Some(&self.bot_id),
                channel: Some("herdr_local"),
                external_thread_id: None,
                scope_space_id: None,
                scope_repo: None,
            },
            &self.secrets,
        )?;
        let prefix = self.get_frozen_prefix(&chat);
        self.providers
            .warm_chat(chat_id, &prefix.content, &prefix.hash)
            .await;
        Ok(())
    }

    pub async fn enqueue_turn(
        self: &Arc<Self>,
        input: SendChatInput,
    ) -> CoreResult<SendChatResponse> {
        if self.closing.load(Ordering::Acquire) {
            return Err(CoreError::Unavailable {
                code: "brain_stopping",
                message: "Daemon is shutting down".to_string(),
            });
        }

        let selection = self
            .providers
            .resolve_turn_selection(&input.message.model_selection)?;

        let (chat, turn, duplicate) = self.db.submit_turn(
            EnsureChatParams {
                chat_id: &input.chat_id,
                bot_id: Some(&self.bot_id),
                channel: Some(&input.channel),
                external_thread_id: input.external_thread_id.as_deref(),
                scope_space_id: input.message.scope_space_id.as_deref(),
                scope_repo: input.message.scope_repo.as_deref(),
            },
            &input.message.client_msg_id,
            &input.message.text,
            "user",
            &self.secrets,
        )?;

        if duplicate {
            return Ok(SendChatResponse {
                ok: true,
                chat_id: Some(chat.chat_id),
                turn_id: Some(turn.turn_id),
                status: Some(turn.status),
                duplicate: Some(true),
            });
        }

        let parsed_refs = parse_mention_refs(&input.message.text);
        let context_refs = merge_context_refs(&input.message.context_refs, &parsed_refs);

        let mut user_payload = json!({
            "client_msg_id": turn.client_msg_id,
            "text": turn.user_text,
            "context_refs": context_refs,
            "requested_provider": selection.0,
            "requested_model": selection.1,
        });
        if !selection.2.is_empty()
            && let Some(obj) = user_payload.as_object_mut()
        {
            obj.insert(
                "requested_effort".to_string(),
                Value::String(selection.2.clone()),
            );
        }
        self.db.append_event(
            &chat.chat_id,
            Some(&turn.turn_id),
            "user_msg",
            &user_payload,
            &self.secrets,
        )?;
        self.notify_wakeups();

        let handle = Arc::new(ActiveTurnHandle {
            chat_id: chat.chat_id.clone(),
            turn_id: turn.turn_id.clone(),
            cancel: CancelToken::new(),
            user_cancelled: Arc::new(AtomicBool::new(false)),
            done: Arc::new(Notify::new()),
            finished: Arc::new(AtomicBool::new(false)),
        });

        self.active_turns
            .lock()
            .await
            .insert(turn.turn_id.clone(), Arc::clone(&handle));

        let engine = Arc::clone(self);
        let chat_clone = chat.clone();
        let turn_id_clone = turn.turn_id.clone();
        let user_text = turn.user_text.clone();
        let turn_kind = turn.turn_kind.clone();
        let handle_clone = Arc::clone(&handle);
        let chat_lock = self.chat_lock(&chat.chat_id).await;

        tokio::spawn(async move {
            let _serial_guard = chat_lock.lock().await;
            engine
                .execute_turn(
                    chat_clone,
                    turn_id_clone.clone(),
                    turn_kind,
                    user_text,
                    context_refs,
                    selection,
                    Arc::clone(&handle_clone),
                )
                .await;
            handle_clone.finished.store(true, Ordering::Release);
            handle_clone.done.notify_waiters();
            engine.active_turns.lock().await.remove(&turn_id_clone);
        });

        Ok(SendChatResponse {
            ok: true,
            chat_id: Some(chat.chat_id),
            turn_id: Some(turn.turn_id),
            status: Some("queued".to_string()),
            duplicate: Some(false),
        })
    }

    pub async fn cancel_turn(
        &self,
        chat_id: &str,
        turn_id: Option<&str>,
    ) -> CoreResult<CancelChatResponse> {
        let target = {
            let map = self.active_turns.lock().await;
            if let Some(tid) = turn_id {
                map.get(tid).cloned()
            } else {
                map.values()
                    .find(|h| h.chat_id == chat_id && !h.finished.load(Ordering::Acquire))
                    .cloned()
            }
        };

        if let Some(handle) = target {
            handle.user_cancelled.store(true, Ordering::Release);
            handle.cancel.cancel();
            return Ok(CancelChatResponse {
                ok: true,
                cancelled: true,
                turn_id: Some(handle.turn_id.clone()),
            });
        }

        if let Some(tid) = turn_id
            && let Some(turn) = self.db.get_turn(tid)?
            && turn.chat_id == chat_id
            && matches!(turn.status.as_str(), "queued" | "running")
        {
            let now = now_ms();
            let sel = self.providers.active_selection();
            let done_payload = json!({
                "status": "interrupted",
                "error": "Cancelled by user",
                "provider": sel.provider,
                "model": sel.model,
                "duration_ms": 0,
                "recalled_count": 0,
            });
            let _ = self.db.complete_turn_atomic(
                chat_id,
                tid,
                "interrupted",
                None,
                now,
                &done_payload,
                &self.secrets,
            );
            self.notify_wakeups();
            return Ok(CancelChatResponse {
                ok: true,
                cancelled: true,
                turn_id: Some(tid.to_string()),
            });
        }

        Ok(CancelChatResponse {
            ok: true,
            cancelled: false,
            turn_id: turn_id.map(ToString::to_string),
        })
    }

    pub async fn shutdown(&self) {
        self.closing.store(true, Ordering::Release);
        let handles: Vec<Arc<ActiveTurnHandle>> = {
            let map = self.active_turns.lock().await;
            map.values().cloned().collect()
        };
        for h in &handles {
            h.user_cancelled.store(true, Ordering::Release);
            h.cancel.cancel();
        }
        for h in &handles {
            if !h.finished.load(Ordering::Acquire) {
                let notified = h.done.notified();
                if !h.finished.load(Ordering::Acquire) {
                    let _ = tokio::time::timeout(Duration::from_secs(2), notified).await;
                }
            }
        }
        self.providers.pool.dispose_all().await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_turn(
        &self,
        chat: ChatRow,
        turn_id: String,
        turn_kind: String,
        user_text: String,
        context_refs: Vec<ContextRef>,
        selection: (String, String, String, u64),
        handle: Arc<ActiveTurnHandle>,
    ) {
        let Ok(Some(latest)) = self.db.get_turn(&turn_id) else {
            return;
        };
        if latest.status != "queued" {
            return;
        }

        let started_at = now_ms();
        let (mut active_provider, mut active_model, requested_effort, timeout_ms) = selection;
        let _ = self.db.update_turn_status(
            &turn_id,
            "running",
            Some(started_at),
            None,
            None,
            &self.secrets,
        );

        let emit_status = |phase: &str,
                           provider: &str,
                           model: &str,
                           recalled_count: Option<usize>,
                           session_state: Option<&str>,
                           session_reused: bool,
                           session_reason: Option<&str>,
                           thinking_ms: Option<u64>| {
            let mut p = json!({
                "status": "running",
                "phase": phase,
                "provider": provider,
                "model": model,
            });
            if let Some(obj) = p.as_object_mut() {
                if let Some(rc) = recalled_count {
                    obj.insert("recalled_count".to_string(), json!(rc));
                }
                if let Some(ss) = session_state {
                    obj.insert("session_state".to_string(), json!(ss));
                    obj.insert("session_reused".to_string(), json!(session_reused));
                }
                if let Some(sr) = session_reason {
                    obj.insert("session_reason".to_string(), json!(sr));
                }
                if let Some(tm) = thinking_ms {
                    obj.insert("thinking_ms".to_string(), json!(tm));
                }
                if turn_kind != "user" {
                    obj.insert("turn_kind".to_string(), json!(turn_kind));
                }
            }
            let _ = self.db.append_event(
                &chat.chat_id,
                Some(&turn_id),
                "turn_status",
                &p,
                &self.secrets,
            );
            self.notify_wakeups();
        };

        emit_status(
            "recalling",
            &active_provider,
            &active_model,
            None,
            None,
            false,
            None,
            None,
        );

        if handle.cancel.is_cancelled() {
            let now = now_ms();
            let done_payload = json!({
                "status": "interrupted",
                "error": "Cancelled by user",
                "provider": active_provider,
                "model": active_model,
                "duration_ms": now.saturating_sub(started_at),
                "recalled_count": 0,
            });
            let _ = self.db.complete_turn_atomic(
                &chat.chat_id,
                &turn_id,
                "interrupted",
                None,
                now,
                &done_payload,
                &self.secrets,
            );
            self.notify_wakeups();
            return;
        }

        let prefix = self.get_frozen_prefix(&chat);
        let recalled_memories = if turn_kind == "run_summary" {
            Vec::new()
        } else {
            self.db
                .with_conn(|conn| {
                    search_memory_in(
                        conn,
                        &user_text,
                        chat.scope_repo.as_deref(),
                        5,
                        self.allowed_repo_slugs.as_deref(),
                        &self.secrets,
                    )
                })
                .unwrap_or_default()
        };
        let recalled_count = recalled_memories.len();

        let (history, previous_turn_id) = if turn_kind == "run_summary" {
            (Vec::new(), None)
        } else {
            self.db
                .build_history(&chat.chat_id, &turn_id)
                .unwrap_or_default()
        };

        let request = ModelStreamRequest {
            chat_id: chat.chat_id.clone(),
            turn_id: turn_id.clone(),
            turn_kind: turn_kind.clone(),
            frozen_prefix: prefix.content.clone(),
            frozen_prefix_hash: prefix.hash.clone(),
            dynamic_context: build_dynamic_context_text(&context_refs, &recalled_memories),
            history,
            previous_turn_id,
            user_text: user_text.clone(),
            effort: (!requested_effort.is_empty()).then(|| requested_effort.clone()),
        };

        let (chunk_tx, mut chunk_rx) = mpsc::unbounded_channel::<ModelStreamChunk>();
        let providers_ref = Arc::clone(&self.providers);
        let provider_name = active_provider.clone();
        let model_name = active_model.clone();
        let effort_name = requested_effort.clone();
        let cancel_clone = handle.cancel.clone();
        let refs_clone = context_refs.clone();

        let stream_task = tokio::spawn(async move {
            providers_ref
                .stream_turn(
                    &provider_name,
                    &model_name,
                    &effort_name,
                    &request,
                    &refs_clone,
                    &cancel_clone,
                    |chunk| {
                        let _ = chunk_tx.send(chunk);
                    },
                )
                .await
        });

        let mut current_phase = "starting".to_string();
        let mut session_state: Option<String> = None;
        let mut session_reused = false;
        let mut session_reason: Option<String> = None;
        let mut thinking_ms: Option<u64> = None;
        let mut reply_parts: Vec<String> = Vec::new();
        let mut thinking_parts: Vec<String> = Vec::new();
        let mut pending_thinking = String::new();
        let mut thinking_source: Option<String> = None;
        let mut thinking_deadline: Option<tokio::time::Instant> = None;
        let mut running_tools: HashMap<String, usize> = HashMap::new();
        let mut timed_out = false;
        let turn_deadline =
            tokio::time::Instant::now() + Duration::from_millis(timeout_ms.max(1000));

        let flush_thinking = |pending: &mut String,
                              parts: &mut Vec<String>,
                              source: &Option<String>,
                              deadline: &mut Option<tokio::time::Instant>| {
            *deadline = None;
            if pending.is_empty() {
                return;
            }
            let text = std::mem::take(pending);
            let index = parts.len();
            parts.push(text.clone());
            let mut p = json!({ "text": text, "index": index });
            if let Some(obj) = p.as_object_mut() {
                if let Some(src) = source {
                    obj.insert("source".to_string(), json!(src));
                }
                if turn_kind != "user" {
                    obj.insert("turn_kind".to_string(), json!(turn_kind));
                }
            }
            let _ = self.db.append_event(
                &chat.chat_id,
                Some(&turn_id),
                "thinking_delta",
                &p,
                &self.secrets,
            );
            self.notify_wakeups();
        };

        loop {
            let sleep_thinking = async {
                match thinking_deadline {
                    Some(dl) => tokio::time::sleep_until(dl).await,
                    None => std::future::pending::<()>().await,
                }
            };

            tokio::select! {
                _ = tokio::time::sleep_until(turn_deadline), if !timed_out => {
                    timed_out = true;
                    handle.cancel.cancel();
                }
                _ = sleep_thinking => {
                    flush_thinking(&mut pending_thinking, &mut thinking_parts, &thinking_source, &mut thinking_deadline);
                }
                maybe_chunk = chunk_rx.recv() => {
                    let Some(chunk) = maybe_chunk else {
                        break;
                    };
                    match chunk {
                        ModelStreamChunk::SessionStatus { state, reused, reason } => {
                            session_reused = reused.unwrap_or(state == "reused");
                            current_phase = if matches!(state.as_str(), "cold_start" | "restarting") {
                                "starting".to_string()
                            } else {
                                "thinking".to_string()
                            };
                            session_state = Some(state);
                            session_reason = reason;
                            emit_status(
                                &current_phase,
                                &active_provider,
                                &active_model,
                                Some(recalled_count),
                                session_state.as_deref(),
                                session_reused,
                                session_reason.as_deref(),
                                None,
                            );
                        }
                        ModelStreamChunk::ThinkingDelta { text, source } => {
                            if current_phase != "thinking" {
                                current_phase = "thinking".to_string();
                                emit_status(
                                    &current_phase,
                                    &active_provider,
                                    &active_model,
                                    Some(recalled_count),
                                    session_state.as_deref(),
                                    session_reused,
                                    session_reason.as_deref(),
                                    None,
                                );
                            }
                            if text.is_empty() {
                                continue;
                            }
                            if thinking_source != source {
                                flush_thinking(&mut pending_thinking, &mut thinking_parts, &thinking_source, &mut thinking_deadline);
                                thinking_source = source;
                            }
                            pending_thinking.push_str(&text);
                            if thinking_deadline.is_none() {
                                thinking_deadline = Some(
                                    tokio::time::Instant::now() + Duration::from_millis(THINKING_BATCH_MS)
                                );
                            }
                        }
                        ModelStreamChunk::ToolEvent(mut payload) => {
                            flush_thinking(&mut pending_thinking, &mut thinking_parts, &thinking_source, &mut thinking_deadline);
                            let key = match payload.id.as_deref() {
                                Some(id) if !id.is_empty() => format!("id:{id}"),
                                _ => format!("tool:{}", payload.tool),
                            };
                            let count = running_tools.get(&key).copied().unwrap_or(0);
                            if payload.state == "running" {
                                running_tools.insert(
                                    key.clone(),
                                    if payload.id.is_some() { 1 } else { count + 1 },
                                );
                                if current_phase != "tool" {
                                    current_phase = "tool".to_string();
                                    emit_status(
                                        &current_phase,
                                        &active_provider,
                                        &active_model,
                                        Some(recalled_count),
                                        session_state.as_deref(),
                                        session_reused,
                                        session_reason.as_deref(),
                                        None,
                                    );
                                }
                            }
                            if turn_kind != "user" {
                                payload.turn_kind = Some(turn_kind.clone());
                            }
                            let val = serde_json::to_value(&payload).unwrap_or_else(|_| json!({}));
                            let _ = self.db.append_event(
                                &chat.chat_id,
                                Some(&turn_id),
                                "tool_event",
                                &val,
                                &self.secrets,
                            );
                            self.notify_wakeups();

                            if payload.state != "running" && count > 0 {
                                if count == 1 {
                                    running_tools.remove(&key);
                                } else {
                                    running_tools.insert(key, count - 1);
                                }
                                if running_tools.is_empty() && current_phase == "tool" {
                                    current_phase = "thinking".to_string();
                                    emit_status(
                                        &current_phase,
                                        &active_provider,
                                        &active_model,
                                        Some(recalled_count),
                                        session_state.as_deref(),
                                        session_reused,
                                        session_reason.as_deref(),
                                        None,
                                    );
                                }
                            }
                        }
                        ModelStreamChunk::Delta { text } => {
                            if text.is_empty() {
                                continue;
                            }
                            flush_thinking(&mut pending_thinking, &mut thinking_parts, &thinking_source, &mut thinking_deadline);
                            if current_phase != "streaming" {
                                let first_reply = if thinking_ms.is_none() {
                                    let elapsed = now_ms().saturating_sub(started_at);
                                    thinking_ms = Some(elapsed);
                                    Some(elapsed)
                                } else {
                                    None
                                };
                                current_phase = "streaming".to_string();
                                emit_status(
                                    &current_phase,
                                    &active_provider,
                                    &active_model,
                                    Some(recalled_count),
                                    session_state.as_deref(),
                                    session_reused,
                                    session_reason.as_deref(),
                                    first_reply,
                                );
                            }
                            let index = reply_parts.len();
                            reply_parts.push(text.clone());
                            let mut p = json!({ "text": text, "index": index });
                            if turn_kind != "user"
                                && let Some(obj) = p.as_object_mut()
                            {
                                obj.insert("turn_kind".to_string(), json!(turn_kind));
                            }
                            let _ = self.db.append_event(
                                &chat.chat_id,
                                Some(&turn_id),
                                "delta",
                                &p,
                                &self.secrets,
                            );
                            self.notify_wakeups();
                        }
                        ModelStreamChunk::Meta { provider, model } => {
                            let changed = (!provider.is_empty() && provider != active_provider)
                                || (!model.is_empty() && model != active_model);
                            if !provider.is_empty() {
                                active_provider = provider;
                            }
                            if !model.is_empty() {
                                active_model = model;
                            }
                            if changed && (current_phase != "starting" || session_state.is_some()) {
                                emit_status(
                                    &current_phase,
                                    &active_provider,
                                    &active_model,
                                    Some(recalled_count),
                                    session_state.as_deref(),
                                    session_reused,
                                    session_reason.as_deref(),
                                    None,
                                );
                            }
                        }
                    }
                }
            }
        }

        flush_thinking(
            &mut pending_thinking,
            &mut thinking_parts,
            &thinking_source,
            &mut thinking_deadline,
        );

        let stream_res = match stream_task.await {
            Ok(r) => r,
            Err(join_err) => Err(StreamError::Failed(format!(
                "provider task panicked: {join_err}"
            ))),
        };

        let completed_at = now_ms();
        let duration_ms = completed_at.saturating_sub(started_at);

        let mut base_payload = json!({
            "provider": active_provider,
            "model": active_model,
            "duration_ms": duration_ms,
            "recalled_count": recalled_count,
            "prefix_hash": prefix.hash,
            "frozen_memory_epoch": prefix.epoch,
        });
        if let Some(obj) = base_payload.as_object_mut() {
            if !requested_effort.is_empty() {
                obj.insert("requested_effort".to_string(), json!(requested_effort));
            }
            if !thinking_parts.is_empty() {
                obj.insert("thinking_md".to_string(), json!(thinking_parts.join("")));
            }
            if let Some(tm) = thinking_ms {
                obj.insert("thinking_ms".to_string(), json!(tm));
            }
            if turn_kind != "user" {
                obj.insert("turn_kind".to_string(), json!(turn_kind));
            }
        }

        match stream_res {
            Ok(()) if !handle.cancel.is_cancelled() => {
                let reply_md = redact_text(&reply_parts.join(""), &self.secrets);
                if let Some(obj) = base_payload.as_object_mut() {
                    obj.insert("status".to_string(), json!("succeeded"));
                    obj.insert("reply_md".to_string(), json!(reply_md));
                }
                let _ = self.db.complete_turn_atomic(
                    &chat.chat_id,
                    &turn_id,
                    "succeeded",
                    Some(&reply_md),
                    completed_at,
                    &base_payload,
                    &self.secrets,
                );
            }
            Err(StreamError::Cancelled) | Ok(()) => {
                let (status, err_msg) = if timed_out {
                    ("failed", format!("Turn timed out after {timeout_ms} ms"))
                } else if handle.user_cancelled.load(Ordering::Acquire) {
                    ("interrupted", "Cancelled by user".to_string())
                } else {
                    ("interrupted", "Turn interrupted".to_string())
                };
                if let Some(obj) = base_payload.as_object_mut() {
                    obj.insert("status".to_string(), json!(status));
                    obj.insert("error".to_string(), json!(err_msg));
                }
                let _ = self.db.complete_turn_atomic(
                    &chat.chat_id,
                    &turn_id,
                    status,
                    None,
                    completed_at,
                    &base_payload,
                    &self.secrets,
                );
            }
            Err(StreamError::Failed(err_msg)) => {
                let clean = redact_text(&err_msg, &self.secrets);
                if let Some(obj) = base_payload.as_object_mut() {
                    obj.insert("status".to_string(), json!("failed"));
                    obj.insert("error".to_string(), json!(clean));
                }
                let _ = self.db.complete_turn_atomic(
                    &chat.chat_id,
                    &turn_id,
                    "failed",
                    None,
                    completed_at,
                    &base_payload,
                    &self.secrets,
                );
            }
        }
        self.notify_wakeups();
    }
}

pub struct BotRuntimeManager {
    core: CoreConfig,
    db: DbHandle,
    wakeups: broadcast::Sender<()>,
    engines: StdMutex<HashMap<String, Arc<BrainEngine>>>,
}

impl BotRuntimeManager {
    pub fn new(core: CoreConfig, db: DbHandle, wakeups: broadcast::Sender<()>) -> Self {
        Self {
            core,
            db,
            wakeups,
            engines: StdMutex::new(HashMap::new()),
        }
    }

    pub fn get_or_init(&self, bot_id: &str) -> CoreResult<Arc<BrainEngine>> {
        if !is_valid_bot_id(bot_id) {
            return Err(CoreError::NotFound(format!("bot_not_found: {bot_id}")));
        }
        if let Ok(map) = self.engines.lock()
            && let Some(existing) = map.get(bot_id)
        {
            return Ok(Arc::clone(existing));
        }

        let bot_cfg = load_bot_config(&self.core.config_dir, &self.core.state_dir, bot_id)?;
        let desc = describe_bot(&bot_cfg.bot_dir, bot_id)?;
        let engine = BrainEngine::new(
            &self.core,
            &bot_cfg,
            &desc,
            self.db.clone(),
            self.wakeups.clone(),
        )?;

        let mut map = self
            .engines
            .lock()
            .map_err(|_| CoreError::Internal("engines mutex poisoned".to_string()))?;
        let entry = map
            .entry(bot_id.to_string())
            .or_insert_with(|| Arc::clone(&engine));
        Ok(Arc::clone(entry))
    }

    pub fn resolve_bot_id_for_chat(&self, chat_id: Option<&str>) -> CoreResult<String> {
        let Some(cid) = chat_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok("main".to_string());
        };
        if let Some(chat) = self.db.get_chat(cid)? {
            return Ok(chat.bot_id);
        }
        if let Some((prefix, _)) = cid.split_once(':')
            && is_valid_bot_id(prefix)
            && find_bot_directory(&self.core.config_dir, prefix).is_some()
        {
            return Ok(prefix.to_string());
        }
        Ok("main".to_string())
    }

    pub fn resolve_model_scope(
        &self,
        source_chat_id: Option<&str>,
        explicit_bot_id: Option<&str>,
    ) -> CoreResult<String> {
        let owner = match source_chat_id {
            Some(cid) => self.db.get_chat(cid)?.map(|c| c.bot_id),
            None => None,
        };
        if let (Some(req_b), Some(own_b)) = (explicit_bot_id, owner.as_deref())
            && req_b != own_b
        {
            return Err(CoreError::Conflict {
                code: "bot_mismatch",
                message: format!("Chat belongs to bot {own_b}, not {req_b}"),
            });
        }
        let target = explicit_bot_id.or(owner.as_deref()).unwrap_or("main");
        if !is_valid_bot_id(target) {
            return Err(CoreError::NotFound(format!("bot_not_found: {target}")));
        }
        Ok(target.to_string())
    }

    pub fn select_model(
        &self,
        input: SelectModelRequest,
        subscribed_chat_ids: &[String],
    ) -> CoreResult<SelectModelResponse> {
        let bot_id = self.resolve_model_scope(
            input.source_chat_id.as_deref(),
            input.bot_id.as_deref(),
        )?;
        let engine = self.get_or_init(&bot_id)?;

        // Validate patch against current in-memory state first.
        let current_cfg = engine.providers.model_config_snapshot();
        let current_sel = ModelSelection {
            provider: current_cfg.provider.clone(),
            model: current_cfg.model.clone(),
            effort: current_cfg.effort.clone(),
        };
        let _ = merge_model_selection_patch(&current_sel, &current_cfg.by_agent, &input.patch)?;

        let (written_sel, written_by_agent, rollback) =
            write_model_selection(&engine.bot_dir, &input.patch)?;

        let sync_res = self.db.sync_model_selection_events(
            &bot_id,
            &written_sel,
            input.source_chat_id.as_deref(),
            subscribed_chat_ids,
            &engine.secrets,
        );
        if let Err(err) = sync_res {
            if let Some(rb) = rollback {
                let _ = rb.rollback();
            }
            return Err(err);
        }

        let active = engine
            .providers
            .update_selection(written_sel, written_by_agent)?;
        let effective_effort = engine.providers.catalog().effective_effort;
        engine.notify_wakeups();

        Ok(SelectModelResponse {
            ok: true,
            bot_id: Some(bot_id),
            active: Some(active),
            effective_effort,
        })
    }

    pub fn main_secrets(&self) -> Vec<String> {
        self.get_or_init("main")
            .map(|e| e.secrets.clone())
            .unwrap_or_default()
    }

    pub async fn shutdown_all(&self) {
        let all: Vec<Arc<BrainEngine>> = self
            .engines
            .lock()
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default();
        for engine in all {
            engine.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_mention_refs_deduplicates_and_extracts_all_kinds() {
        let refs = parse_mention_refs(
            "Check @repo:herdr-bot/main and @terminal:t16f, plus @space:sp1 and @agent:codex and @repo:herdr-bot/main again.",
        );
        assert_eq!(refs.len(), 4);
        assert_eq!(refs[0].kind, ContextRefKind::Repo);
        assert_eq!(refs[0].id, "herdr-bot/main");
        assert_eq!(refs[1].kind, ContextRefKind::Terminal);
        assert_eq!(refs[1].id, "t16f");
        assert_eq!(refs[2].kind, ContextRefKind::Space);
        assert_eq!(refs[2].id, "sp1");
        assert_eq!(refs[3].kind, ContextRefKind::Agent);
        assert_eq!(refs[3].id, "codex");
    }
}
