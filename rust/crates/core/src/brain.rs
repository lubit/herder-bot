use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use herdr_bot_protocol::{
    ApprovalDecision, ApprovalResolutionReason, CancelChatResponse, ChatApprovalsResponse,
    ChatClearResponse, ChatTurnRecord, ContextRef, ContextRefKind, DecideApprovalRequest, DecideApprovalResponse,
    ModelCatalog, ModelCatalogProvider, ModelSelection, ModelSelectionPatch, PermissionMode,
    PermissionsResponse, SelectModelRequest, SelectModelResponse, SendChatInput, SendChatResponse,
    ToolApprovalRequestPayload, ToolApprovalResolvedPayload,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify, broadcast, mpsc};

use crate::adapters::{
    ControlCanUseToolRequest, ModelStreamChunk, ModelStreamRequest, carbon_env_overrides,
    control_response_allow, control_response_deny,
};
use crate::agents::{
    BUILTIN_CLI_AGENT_IDS, DiscoverAgentsOptions, HerdrAgentDiscoveryResult, ResolvedCliLaunch,
    discover_herdr_agents,
};
use crate::approval::{ApprovalBroker, ApprovalEventSink, ApprovalOutcome, ApprovalRegistration};
use crate::config::{
    BotAgentLaunchConfig, BotConfig, BotDescriptor, ModelConfig, bot_cli_environment,
    collect_runtime_secrets, describe_bot, effective_permission_mode, is_valid_bot_id,
    load_bot_config, merge_model_selection_patch, normalize_extra_allowed_tools,
    read_bot_file_bytes_under, read_bot_file_under, read_bot_settings, resolve_gateway_config,
    resolve_model_config, validate_bot_extra_allowed_tools, validate_bot_permission_mode,
    write_model_selection, write_permission_mode,
};
use crate::db::{
    ChatRow, DbHandle, EnsureChatParams, FrozenPrefixDbSnapshot, PublishedMemoryRev, now_ms,
};
use crate::effort::{
    is_valid_provider, normalize_effort_input, normalize_provider_id, resolve_effective_effort,
    supported_efforts_for_provider,
};
use crate::memory::{MemoryAccess, MemorySearchHit, MemorySearchOptions, search_memory_in};
use crate::pool::{
    CancelToken, ControlRequestHandler, DEFAULT_INTERRUPT_GRACE_MS, DEFAULT_MAX_SESSIONS,
    JsonLineProcess, PersistentCliPool, PersistentSessionSpec, PersistentSpecKind, StreamError,
    run_gemini_oneshot,
};
use crate::redact::{redact_text, sha256_hex};
use crate::repo_id::{RepositoryScope, scope_label};
use crate::{CoreConfig, CoreError, CoreResult};

const THINKING_BATCH_MS: u64 = 90;

#[derive(Debug, Clone)]
pub struct FrozenPrefixSnapshot {
    pub epoch: i64,
    pub context_epoch: i64,
    pub scope_repo: Option<String>,
    pub published_rev: Option<String>,
    pub compiled_hash: String,
    pub user_hash: String,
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

fn compute_permission_scope_hash(
    desc: &BotDescriptor,
    effective_extra_allowed_tools: &[String],
    strict_mcp: bool,
    permission_mode: PermissionMode,
) -> String {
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
        "extraAllowedTools": effective_extra_allowed_tools,
        "strictMcp": strict_mcp,
        "permissionMode": permission_mode.as_str(),
    });
    short_hash(&v.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BotTomlVersion {
    dev: u64,
    ino: u64,
    len: u64,
    mode: u32,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
}

fn stat_bot_toml_version(path: &Path) -> Option<BotTomlVersion> {
    let meta = fs::symlink_metadata(path).ok()?;
    #[cfg(unix)]
    {
        Some(BotTomlVersion {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mode: meta.mode(),
            mtime: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        })
    }
    #[cfg(not(unix))]
    {
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| (d.as_secs() as i64, d.subsec_nanos() as i64))
            .unwrap_or((0, 0));
        Some(BotTomlVersion {
            dev: 0,
            ino: 0,
            len: meta.len(),
            mode: 0,
            mtime: mtime.0,
            mtime_nsec: mtime.1,
            ctime: 0,
            ctime_nsec: 0,
        })
    }
}

#[derive(Debug, Clone)]
struct ModelRuntimeState {
    config: ModelConfig,
    disk_selection: ModelSelection,
    disk_by_agent: BTreeMap<String, String>,
    file_version: Option<BotTomlVersion>,
    config_error: Option<String>,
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

fn is_cli_engine(engine: &str) -> bool {
    BUILTIN_CLI_AGENT_IDS.contains(&engine)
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
    bot_dir: PathBuf,
    bot_descriptor: BotDescriptor,
    env_model_override: bool,
    pub cwd: PathBuf,
    home_dir: PathBuf,
    base_env: BTreeMap<String, String>,
    pub secrets: Vec<String>,
    bot_agents: BTreeMap<String, BotAgentLaunchConfig>,
    allow_shell_launcher: bool,
    mcp_config_path: Option<PathBuf>,
    gateway_configured: bool,
    gateway_models: Vec<String>,
    gateway_config: Option<crate::config::ResolvedGatewayConfig>,
    gateway_runtime: StdMutex<Option<(DbHandle, PathBuf, RepositoryScope)>>,
    pub pool: PersistentCliPool,
    model_state: StdMutex<ModelRuntimeState>,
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
        let env_model_override = bot_cfg.bot_id == "main"
            && core
                .env
                .get("HERDR_BOT_MODEL")
                .map(|s| s.trim())
                .is_some_and(|s| !s.is_empty());

        let mut raw_model = bot_cfg.bot.model.clone();
        raw_model.extra_allowed_tools =
            normalize_extra_allowed_tools(&raw_model.extra_allowed_tools)?;
        validate_bot_extra_allowed_tools(&bot_cfg.bot_id, &raw_model.extra_allowed_tools)?;
        validate_bot_permission_mode(&bot_cfg.bot_id, raw_model.permission_mode)?;
        if bot_cfg.bot_id != "main" {
            raw_model.extra_allowed_tools.clear();
            raw_model.permission_mode = PermissionMode::None;
        }
        let disk_selection = ModelSelection {
            provider: raw_model.provider.clone(),
            model: raw_model.model.clone(),
            effort: raw_model.effort.clone(),
        };
        let disk_by_agent = raw_model.by_agent.clone();
        let initial_model = resolve_model_config(raw_model, &core.env, &bot_cfg.bot_id)?;
        let file_version = stat_bot_toml_version(&bot_cfg.bot_dir.join("bot.toml"));
        let idle_ttl = Duration::from_millis(initial_model.session_idle_ms);
        let pool = PersistentCliPool::new(
            idle_ttl,
            DEFAULT_MAX_SESSIONS,
            Duration::from_millis(DEFAULT_INTERRUPT_GRACE_MS),
        );
        let mcp_config_path = [
            bot_cfg.bot_dir.join(".mcp.json"),
            bot_cfg.bot_dir.join("mcp.json"),
        ]
        .into_iter()
        .find(|p| p.exists());
        let resolved_gateway =
            resolve_gateway_config(&bot_cfg.bot.gateway, &core.env, &bot_cfg.bot_id);
        let gateway_configured = resolved_gateway.is_some();
        let gateway_models = resolved_gateway
            .as_ref()
            .map(|g| g.models.clone())
            .unwrap_or_default();
        let home_dir = resolve_home_dir(&core.env);
        let allow_shell_launcher =
            bot_cfg.bot_id == "main" && bot_cfg.bot.allow_shell_launcher.unwrap_or(true);

        Ok(Self {
            bot_id: bot_cfg.bot_id.clone(),
            bot_dir: bot_cfg.bot_dir.clone(),
            bot_descriptor: desc.clone(),
            env_model_override,
            cwd: core.cwd.clone(),
            home_dir,
            base_env,
            secrets,
            bot_agents: bot_cfg.bot.agents.clone(),
            allow_shell_launcher,
            mcp_config_path,
            gateway_configured,
            gateway_models,
            gateway_config: resolved_gateway,
            gateway_runtime: StdMutex::new(None),
            pool,
            model_state: StdMutex::new(ModelRuntimeState {
                config: initial_model,
                disk_selection,
                disk_by_agent,
                file_version,
                config_error: None,
            }),
        })
    }

    pub fn set_gateway_runtime(
        &self,
        db: DbHandle,
        memory_dir: PathBuf,
        repositories: RepositoryScope,
    ) {
        *self.gateway_runtime.lock().unwrap() = Some((db, memory_dir, repositories));
    }

    pub fn refresh_bot_settings_from_disk(&self) {
        let toml_path = self.bot_dir.join("bot.toml");
        let current_version = stat_bot_toml_version(&toml_path);

        let needs_reload = {
            let Ok(guard) = self.model_state.lock() else {
                return;
            };
            guard.file_version != current_version
        };
        if !needs_reload {
            return;
        }

        let loaded = read_bot_settings(&self.bot_dir).and_then(|settings| {
            validate_bot_extra_allowed_tools(&self.bot_id, &settings.model.extra_allowed_tools)?;
            validate_bot_permission_mode(&self.bot_id, settings.model.permission_mode)?;
            Ok(settings)
        });

        let Ok(mut guard) = self.model_state.lock() else {
            return;
        };
        guard.file_version = current_version;

        match loaded {
            Ok(settings) => {
                guard.config_error = None;
                let next_disk_sel = ModelSelection {
                    provider: settings.model.provider.clone(),
                    model: settings.model.model.clone(),
                    effort: settings.model.effort.clone(),
                };
                let next_disk_by_agent = settings.model.by_agent.clone();

                // Always refresh permission settings even when HERDR_BOT_MODEL is set.
                guard.config.extra_allowed_tools = if self.bot_id == "main" {
                    settings.model.extra_allowed_tools
                } else {
                    Vec::new()
                };
                guard.config.permission_mode = if self.bot_id == "main" {
                    settings.model.permission_mode
                } else {
                    PermissionMode::None
                };
                guard.config.approval_timeout_ms = settings.model.approval_timeout_ms;
                guard.config.strict_mcp = settings.model.strict_mcp;
                guard.config.timeout_ms = settings.model.timeout_ms;
                guard.config.session_idle_ms = settings.model.session_idle_ms;

                if !self.env_model_override {
                    if guard.disk_selection != next_disk_sel {
                        guard.config.provider = next_disk_sel.provider.clone();
                        guard.config.model = next_disk_sel.model.clone();
                        guard.config.effort = next_disk_sel.effort.clone();
                    }
                    if guard.disk_by_agent != next_disk_by_agent {
                        guard.config.by_agent = next_disk_by_agent.clone();
                    }
                }
                guard.disk_selection = next_disk_sel;
                guard.disk_by_agent = next_disk_by_agent;
            }
            Err(err) => {
                let msg = redact_text(&err.to_string(), &self.secrets);
                eprintln!(
                    "[herdr-bot] failed to reload bot.toml for bot={}: {msg}",
                    self.bot_id
                );
                guard.config_error = Some(msg);
            }
        }
    }

    fn model_runtime_snapshot(&self) -> (ModelConfig, Option<String>) {
        self.refresh_bot_settings_from_disk();
        self.model_state
            .lock()
            .map(|g| (g.config.clone(), g.config_error.clone()))
            .unwrap_or_else(|_| {
                (
                    ModelConfig::default(),
                    Some("model_state mutex poisoned".to_string()),
                )
            })
    }

    pub fn model_config_snapshot(&self) -> ModelConfig {
        self.model_runtime_snapshot().0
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

    pub fn set_permission_mode_cached(&self, mode: PermissionMode) -> CoreResult<()> {
        let mut guard = self
            .model_state
            .lock()
            .map_err(|_| CoreError::Internal("model_state mutex poisoned".to_string()))?;
        guard.config.permission_mode = mode;
        guard.file_version = stat_bot_toml_version(&self.bot_dir.join("bot.toml"));
        Ok(())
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
        guard.config.provider = next_sel.provider.clone();
        guard.config.model = next_sel.model.clone();
        guard.config.effort = next_sel.effort.clone();
        guard.config.by_agent = next_by_agent.clone();
        guard.disk_selection = next_sel.clone();
        guard.disk_by_agent = next_by_agent;
        Ok(next_sel)
    }

    pub fn resolve_turn_selection(
        &self,
        override_patch: &ModelSelectionPatch,
    ) -> CoreResult<(String, String, String, Option<u64>)> {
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
                provider = "gateway".to_string();
            } else {
                return Err(CoreError::Unavailable {
                    code: "no_provider_available",
                    message: "No installed CLI model provider found for auto mode".to_string(),
                });
            }
        }

        let timeout_ms = if is_cli_engine(&provider) || base.timeout_ms == 0 {
            None
        } else {
            Some(base.timeout_ms)
        };
        Ok((provider, model, effort, timeout_ms))
    }

    #[cfg_attr(not(test), allow(dead_code))]
    #[allow(clippy::too_many_arguments)]
    fn build_persistent_spec(
        &self,
        provider: &str,
        model: &str,
        effort: &str,
        context_epoch: i64,
        frozen_prefix: &str,
        prefix_hash: &str,
    ) -> CoreResult<Option<PersistentSessionSpec>> {
        self.build_persistent_spec_for_turn(
            provider,
            model,
            effort,
            context_epoch,
            frozen_prefix,
            prefix_hash,
            "user",
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build_persistent_spec_for_turn(
        &self,
        provider: &str,
        model: &str,
        effort: &str,
        context_epoch: i64,
        frozen_prefix: &str,
        prefix_hash: &str,
        turn_kind: &str,
    ) -> CoreResult<Option<PersistentSessionSpec>> {
        if !matches!(provider, "codex" | "claude" | "claude-carbon" | "agy") {
            return Ok(None);
        }
        let (model_cfg, config_error) = self.model_runtime_snapshot();
        if matches!(provider, "claude" | "claude-carbon")
            && let Some(ref err_msg) = config_error
        {
            return Err(CoreError::InvalidInput(err_msg.clone()));
        }
        let effective_extra_allowed_tools = if self.bot_id == "main" {
            model_cfg.extra_allowed_tools.clone()
        } else {
            Vec::new()
        };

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
        let permission_mode = effective_permission_mode(
            &self.bot_id,
            turn_kind,
            &engine,
            model_cfg.permission_mode,
        );

        let kind = match engine.as_str() {
            "codex" => PersistentSpecKind::CodexAppServer {
                frozen_prefix: frozen_prefix.to_string(),
            },
            "claude" | "claude-carbon" => {
                if let Some(err_msg) = config_error {
                    return Err(CoreError::InvalidInput(err_msg));
                }
                PersistentSpecKind::ClaudeStream {
                    strict_mcp: model_cfg.strict_mcp,
                    mcp_config_path: self.mcp_config_path.clone(),
                    extra_allowed_tools: effective_extra_allowed_tools.clone(),
                    extra_args,
                    frozen_prefix: frozen_prefix.to_string(),
                    permission_mode,
                }
            }
            "agy" => PersistentSpecKind::AgyStream { extra_args },
            _ => return Ok(None),
        };

        let mcp_hash = compute_mcp_config_hash(self.mcp_config_path.as_deref());
        let permission_scope_hash = compute_permission_scope_hash(
            &self.bot_descriptor,
            &effective_extra_allowed_tools,
            model_cfg.strict_mcp,
            permission_mode,
        );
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
            context_epoch,
            prefix_hash: prefix_hash.to_string(),
            mcp_config_hash: mcp_hash,
            permission_scope_hash,
            kind,
        }))
    }

    pub async fn warm_chat_checked<F>(
        &self,
        chat_id: &str,
        context_epoch: i64,
        frozen_prefix: &str,
        prefix_hash: &str,
        is_still_current: F,
    ) -> bool
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        let Ok((provider, model, effort, _)) =
            self.resolve_turn_selection(&ModelSelectionPatch::default())
        else {
            return false;
        };
        if let Ok(Some(spec)) = self.build_persistent_spec(
            &provider,
            &model,
            &effort,
            context_epoch,
            frozen_prefix,
            prefix_hash,
        ) {
            return self
                .pool
                .warm_checked(chat_id, spec, true, is_still_current)
                .await;
        }
        false
    }

    #[cfg_attr(not(test), allow(dead_code))]
    #[allow(clippy::too_many_arguments)]
    pub async fn stream_turn<F>(
        &self,
        provider: &str,
        model: &str,
        effort: &str,
        context_epoch: i64,
        request: &ModelStreamRequest,
        context_refs: &[ContextRef],
        cancel: &CancelToken,
        on_chunk: F,
    ) -> Result<(), StreamError>
    where
        F: FnMut(ModelStreamChunk),
    {
        self.stream_turn_with_approvals(
            provider,
            model,
            effort,
            context_epoch,
            request,
            context_refs,
            cancel,
            None,
            on_chunk,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn stream_turn_with_approvals<F>(
        &self,
        provider: &str,
        model: &str,
        effort: &str,
        context_epoch: i64,
        request: &ModelStreamRequest,
        context_refs: &[ContextRef],
        cancel: &CancelToken,
        control_handler: Option<&Arc<dyn ControlRequestHandler>>,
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
            "gateway" => {
                let Some(ref gw_cfg) = self.gateway_config else {
                    return Err(StreamError::Failed(
                        "gateway: not configured (set [gateway].base_url or HERDR_BOT_GATEWAY_URL)"
                            .to_string(),
                    ));
                };
                let (db, memory_dir, repositories) = match self
                    .gateway_runtime
                    .lock()
                    .unwrap()
                    .as_ref()
                    .cloned()
                {
                    Some((d, m, r)) => (Some(d), Some(m), Some(r)),
                    None => (None, None, None),
                };
                let tool_ctx = crate::gateway::GatewayToolContext {
                    bot_id: self.bot_id.clone(),
                    bot_dir: self.bot_dir.clone(),
                    bot_descriptor: self.bot_descriptor.clone(),
                    cwd: self.cwd.clone(),
                    home_dir: self.home_dir.clone(),
                    secrets: self.secrets.clone(),
                    db,
                    memory_dir,
                    repositories,
                };
                crate::gateway::stream_gateway_turn(
                    gw_cfg,
                    &tool_ctx,
                    request,
                    model,
                    effort,
                    cancel,
                    on_chunk,
                )
                .await
            }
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
                    .build_persistent_spec_for_turn(
                        provider,
                        model,
                        effort,
                        context_epoch,
                        &request.frozen_prefix,
                        &request.frozen_prefix_hash,
                        &request.turn_kind,
                    )
                    .map_err(|e| StreamError::Failed(e.to_string()))?
                    .ok_or_else(|| {
                        StreamError::Failed(format!("Unsupported CLI provider: {provider}"))
                    })?;
                self.pool
                    .stream_with_approvals(&spec, request, cancel, control_handler, on_chunk)
                    .await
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

const COMPILED_BEGIN: &str = "<!-- herdr-bot-compiled -->";
const COMPILED_END: &str = "<!-- /herdr-bot-compiled -->";
const CONTENT_HASH_PREFIX: &str = "<!-- content_hash: ";
const MAX_SCOPED_MEMORY_FILE_CHARS: usize = 96_000;
const MAX_USER_PROFILE_CHARS: usize = 6_000;

fn compiled_memory_index_path(memory_dir: &Path, bot_id: &str) -> PathBuf {
    if bot_id == "main" {
        memory_dir.join("MEMORY.md")
    } else {
        memory_dir.join("bots").join(bot_id).join("MEMORY.md")
    }
}

fn compiled_repo_knowledge_path(memory_dir: &Path, canonical_repo_id: &str) -> PathBuf {
    memory_dir
        .join("knowledge")
        .join(format!("{canonical_repo_id}.md"))
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Reads a compiled Markdown file strictly contained under `root` and verifies its
/// `<!-- content_hash: <sha256> -->` header on raw UTF-8 body bytes when present (aligned
/// with TS `verifiedMemoryMarkdown()` in `src/memory/compiler.ts`).
/// Returns `None` if missing, empty, invalid UTF-8, escaping `root` (including ancestor
/// symlinks), or failing hash verification.
fn read_verified_compiled_file(
    root: &Path,
    path: &Path,
    max_chars: usize,
) -> Option<(String, Option<String>)> {
    let bytes = match read_bot_file_bytes_under(root, path) {
        Ok(Some(b)) => b,
        Ok(None) => return None,
        Err(err) => {
            eprintln!(
                "[herdr-bot] blocked unsafe memory file read {}: {err}",
                path.display()
            );
            return None;
        }
    };

    let mut verified_hash: Option<String> = None;
    if bytes.starts_with(CONTENT_HASH_PREFIX.as_bytes()) {
        let Some(nl) = bytes.iter().position(|&b| b == b'\n') else {
            eprintln!(
                "[herdr-bot] rejecting malformed content_hash header in {}",
                path.display()
            );
            return None;
        };
        let header_bytes = bytes[..nl].strip_suffix(b"\r").unwrap_or(&bytes[..nl]);
        let Ok(header_str) = std::str::from_utf8(header_bytes) else {
            return None;
        };
        let after_prefix = header_str.strip_prefix(CONTENT_HASH_PREFIX)?;
        let hash_part = after_prefix.strip_suffix(" -->")?;
        if !is_sha256_hex(hash_part) {
            return None;
        }
        let actual = sha256_hex(&bytes[nl + 1..]);
        if actual != hash_part {
            eprintln!(
                "[herdr-bot] content_hash mismatch in {} (expected {hash_part}, got {actual})",
                path.display()
            );
            return None;
        }
        verified_hash = Some(hash_part.to_string());
    }

    let Ok(raw) = String::from_utf8(bytes) else {
        eprintln!(
            "[herdr-bot] rejecting non-UTF-8 memory file {}",
            path.display()
        );
        return None;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(max_chars).collect();
    Some((bounded, verified_hash))
}

fn strip_compiled_and_hash_sections(markdown: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_compiled = false;
    for line in markdown.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with(CONTENT_HASH_PREFIX) && trimmed.ends_with(" -->") {
            continue;
        }
        if trimmed == COMPILED_BEGIN {
            in_compiled = true;
            continue;
        }
        if trimmed == COMPILED_END {
            in_compiled = false;
            continue;
        }
        if !in_compiled {
            out.push(line.to_string());
        }
    }
    while out.first().is_some_and(|l| l.trim().is_empty()) {
        out.remove(0);
    }
    while out.last().is_some_and(|l| l.trim().is_empty()) {
        out.pop();
    }
    out
}

fn strip_legacy_user_sections(markdown: &str) -> String {
    let mut out = Vec::new();
    let mut legacy_tag: Option<String> = None;
    for line in markdown.lines() {
        let trimmed = line.trim();
        if legacy_tag.is_none()
            && let Some(rest) = trimmed.strip_prefix("<!-- herdr-bot-start ")
            && let Some(tag) = rest.strip_suffix(" -->")
            && !tag.is_empty()
            && tag
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        {
            legacy_tag = Some(format!("<!-- herdr-bot-end {tag} -->"));
            continue;
        }
        if let Some(ref end_marker) = legacy_tag {
            if trimmed == end_marker {
                legacy_tag = None;
            }
            continue;
        }
        out.push(line);
    }
    out.join("\n").trim().to_string()
}

/// Mirrors TS `composeMemorySnapshot()` in `src/memory/compiler.ts`.
fn compose_memory_snapshot(bot_index: &str, repo_index: &str) -> String {
    if repo_index.trim().is_empty() {
        return bot_index.trim().to_string();
    }
    let repo_entries: Vec<String> = repo_index
        .lines()
        .filter(|l| l.starts_with("- "))
        .take(60)
        .map(ToOwned::to_owned)
        .collect();
    let local = strip_compiled_and_hash_sections(bot_index);
    let local_set: HashSet<&str> = local.iter().map(String::as_str).collect();
    let bot_entries: Vec<String> = bot_index
        .lines()
        .filter(|l| l.starts_with("- ") && !local_set.contains(*l))
        .map(ToOwned::to_owned)
        .collect();

    let mut seen = HashSet::new();
    let mut generated = Vec::new();
    for line in repo_entries.into_iter().chain(bot_entries.into_iter()) {
        if seen.insert(line.clone()) {
            generated.push(line);
        }
    }

    let budget = 120usize;
    let first: Vec<String> = if local.is_empty() {
        vec!["# MEMORY".to_string()]
    } else {
        local.into_iter().take(budget.saturating_sub(5)).collect()
    };
    let max_gen = budget.saturating_sub(first.len() + 4);
    let mut body_lines = first;
    body_lines.push(String::new());
    body_lines.push(COMPILED_BEGIN.to_string());
    body_lines.extend(generated.into_iter().take(max_gen));
    body_lines.push(COMPILED_END.to_string());
    let body = format!("{}\n", body_lines.join("\n"));
    let hash = sha256_hex(body.as_bytes());
    format!("{CONTENT_HASH_PREFIX}{hash} -->\n{body}")
}

fn compact_compiled_item_text(text: &str) -> String {
    collapse_whitespace(text)
        .replace('<', "&lt;")
        .chars()
        .take(230)
        .collect()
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

const MAX_RECALLED_MEMORY_CHARS: usize = 6000;
const MAX_RECALLED_ITEM_SUMMARY_CHARS: usize = 1000;

fn collapse_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars_safe(input: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut iter = input.chars();
    let taken: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        if max_chars <= 1 {
            return "…".to_string();
        }
        let mut prefix: String = taken.chars().take(max_chars - 1).collect();
        prefix.push('…');
        prefix
    } else {
        taken
    }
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
        let header = "### Recalled Memory";
        let mut lines = vec![header.to_string()];
        let mut used_chars = header.chars().count();
        for m in memories {
            let remaining = MAX_RECALLED_MEMORY_CHARS.saturating_sub(used_chars + 1);
            if remaining < 24 {
                break;
            }
            let clean_title = truncate_chars_safe(&collapse_whitespace(&m.title), 140);
            let prefix = format!("- [{}] {} ({}): ", m.verified_level, clean_title, m.episode_id);
            let prefix_chars = prefix.chars().count();
            let line = if prefix_chars >= remaining {
                if lines.len() > 1 {
                    break;
                }
                truncate_chars_safe(
                    &format!("- [{}] ({}) {}", m.verified_level, m.episode_id, clean_title),
                    remaining,
                )
            } else {
                let summary_budget = (remaining - prefix_chars).min(MAX_RECALLED_ITEM_SUMMARY_CHARS);
                let clean_summary =
                    truncate_chars_safe(&collapse_whitespace(&m.summary_md), summary_budget);
                if clean_summary.is_empty() {
                    format!("- [{}] {} ({})", m.verified_level, clean_title, m.episode_id)
                } else {
                    format!("{prefix}{clean_summary}")
                }
            };
            let line_chars = line.chars().count();
            if used_chars + 1 + line_chars > MAX_RECALLED_MEMORY_CHARS {
                break;
            }
            used_chars += 1 + line_chars;
            lines.push(line);
        }
        if lines.len() > 1 {
            sections.push(lines.join("\n"));
        }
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

struct DbApprovalSink {
    db: DbHandle,
    wakeups: broadcast::Sender<()>,
    secrets: Vec<String>,
    turn_meta: StdMutex<HashMap<String, (String, String)>>,
}

impl DbApprovalSink {
    fn new(db: DbHandle, wakeups: broadcast::Sender<()>, secrets: Vec<String>) -> Self {
        Self {
            db,
            wakeups,
            secrets,
            turn_meta: StdMutex::new(HashMap::new()),
        }
    }

    fn set_turn_meta(&self, turn_id: &str, provider: &str, model: &str) {
        if let Ok(mut meta) = self.turn_meta.lock() {
            meta.insert(turn_id.to_string(), (provider.to_string(), model.to_string()));
        }
    }

    fn clear_turn_meta(&self, turn_id: &str) {
        if let Ok(mut meta) = self.turn_meta.lock() {
            meta.remove(turn_id);
        }
    }

    fn meta_for(&self, turn_id: &str) -> (String, String) {
        self.turn_meta
            .lock()
            .ok()
            .and_then(|m| m.get(turn_id).cloned())
            .unwrap_or_default()
    }
}

impl ApprovalEventSink for DbApprovalSink {
    fn on_request(&self, req: &ToolApprovalRequestPayload, became_blocked: bool) {
        let payload = serde_json::to_value(req).unwrap_or_else(|_| json!({}));
        let _ = self.db.append_event(
            &req.chat_id,
            Some(&req.turn_id),
            "tool_approval_request",
            &payload,
            &self.secrets,
        );
        if became_blocked
            && self
                .db
                .set_turn_status_if_matches(&req.turn_id, "running", "needs_you")
                .unwrap_or(false)
        {
            let (provider, model) = self.meta_for(&req.turn_id);
            let mut status_payload = json!({
                "status": "needs_you",
                "phase": "approval",
            });
            if let Some(obj) = status_payload.as_object_mut() {
                if !provider.is_empty() {
                    obj.insert("provider".to_string(), json!(provider));
                }
                if !model.is_empty() {
                    obj.insert("model".to_string(), json!(model));
                }
            }
            let _ = self.db.append_event(
                &req.chat_id,
                Some(&req.turn_id),
                "turn_status",
                &status_payload,
                &self.secrets,
            );
        }
        let _ = self.wakeups.send(());
    }

    fn on_resolved(&self, ev: &ToolApprovalResolvedPayload, cleared_blocked: bool) {
        let payload = serde_json::to_value(ev).unwrap_or_else(|_| json!({}));
        let _ = self.db.append_event(
            &ev.chat_id,
            Some(&ev.turn_id),
            "tool_approval_resolved",
            &payload,
            &self.secrets,
        );
        if cleared_blocked
            && self
                .db
                .set_turn_status_if_matches(&ev.turn_id, "needs_you", "running")
                .unwrap_or(false)
        {
            let (provider, model) = self.meta_for(&ev.turn_id);
            let mut status_payload = json!({
                "status": "running",
                "phase": "tool",
            });
            if let Some(obj) = status_payload.as_object_mut() {
                if !provider.is_empty() {
                    obj.insert("provider".to_string(), json!(provider));
                }
                if !model.is_empty() {
                    obj.insert("model".to_string(), json!(model));
                }
            }
            let _ = self.db.append_event(
                &ev.chat_id,
                Some(&ev.turn_id),
                "turn_status",
                &status_payload,
                &self.secrets,
            );
        }
        let _ = self.wakeups.send(());
    }
}

struct BrokerControlHandler {
    broker: Arc<ApprovalBroker>,
    timeout_ms: u64,
    summarize: bool,
}

impl ControlRequestHandler for BrokerControlHandler {
    fn handle_control_request(
        &self,
        proc: Arc<JsonLineProcess>,
        chat_id: &str,
        turn_id: &str,
        req: ControlCanUseToolRequest,
        cancel: CancelToken,
    ) {
        if self.summarize && is_orchestration_tool(&req.tool_name) {
            let line = control_response_deny(&req.request_id, "Orchestration is disabled during a Run summary");
            tokio::spawn(async move { let _ = proc.write_line(&line).await; });
            return;
        }
        match self
            .broker
            .register_or_auto_allow(chat_id, turn_id, &req, self.timeout_ms)
        {
            ApprovalRegistration::AutoAllowed { .. } => {
                let line = control_response_allow(&req.request_id, &req.input);
                tokio::spawn(async move {
                    let _ = proc.write_line(&line).await;
                });
            }
            ApprovalRegistration::Pending { payload, rx } => {
                let broker = Arc::clone(&self.broker);
                let approval_id = payload.approval_id;
                let request_id = req.request_id;
                let raw_input = req.input;
                let timeout_dur = Duration::from_millis(self.timeout_ms);
                tokio::spawn(async move {
                    let outcome = tokio::select! {
                        res = rx => match res {
                            Ok(out) => out,
                            Err(_) => ApprovalOutcome {
                                decision: ApprovalDecision::Deny,
                                message: Some("Approval channel closed".to_string()),
                            },
                        },
                        _ = tokio::time::sleep(timeout_dur) => {
                            broker.resolve_internal(
                                &approval_id,
                                ApprovalDecision::Deny,
                                ApprovalResolutionReason::Timeout,
                                Some("Approval timed out".to_string()),
                            );
                            ApprovalOutcome {
                                decision: ApprovalDecision::Deny,
                                message: Some("Approval timed out".to_string()),
                            }
                        }
                        _ = cancel.cancelled() => {
                            broker.resolve_internal(
                                &approval_id,
                                ApprovalDecision::Deny,
                                ApprovalResolutionReason::Cancelled,
                                Some("Turn cancelled by user".to_string()),
                            );
                            ApprovalOutcome {
                                decision: ApprovalDecision::Deny,
                                message: Some("Turn cancelled by user".to_string()),
                            }
                        }
                        _ = proc.closed() => {
                            broker.resolve_internal(
                                &approval_id,
                                ApprovalDecision::Deny,
                                ApprovalResolutionReason::ProcessExit,
                                Some("CLI session exited".to_string()),
                            );
                            return;
                        }
                    };
                    let line = match outcome.decision {
                        ApprovalDecision::AllowOnce | ApprovalDecision::AllowSession => {
                            control_response_allow(&request_id, &raw_input)
                        }
                        ApprovalDecision::Deny => {
                            let msg = outcome.message.as_deref().unwrap_or("Denied by user");
                            control_response_deny(&request_id, msg)
                        }
                    };
                    let _ = proc.write_line(&line).await;
                });
            }
        }
    }

    fn on_turn_end(&self, turn_id: &str, cancelled: bool) {
        let reason = if cancelled {
            ApprovalResolutionReason::Cancelled
        } else {
            ApprovalResolutionReason::ProcessExit
        };
        self.broker.cancel_turn(turn_id, reason);
    }
}

fn is_orchestration_tool(name: &str) -> bool {
    let name = name.strip_prefix("mcp__herdr-bot__").unwrap_or(name);
    matches!(name, "worker_dispatch" | "run_dispatch" | "bot_delegate")
}

pub struct BrainEngine {
    pub bot_id: String,
    pub bot_dir: PathBuf,
    memory_dir: PathBuf,
    db: DbHandle,
    pub providers: Arc<ProviderRegistry>,
    wakeups: broadcast::Sender<()>,
    pub secrets: Vec<String>,
    pub repositories: RepositoryScope,
    approvals: Arc<ApprovalBroker>,
    approval_sink: Arc<DbApprovalSink>,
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
        let repositories = RepositoryScope::for_bot(bot_cfg, desc, &core.cwd);
        providers.set_gateway_runtime(
            db.clone(),
            bot_cfg.memory_dir.clone(),
            repositories.clone(),
        );
        let approval_sink = Arc::new(DbApprovalSink::new(
            db.clone(),
            wakeups.clone(),
            secrets.clone(),
        ));
        let approvals = Arc::new(ApprovalBroker::new(
            approval_sink.clone(),
            secrets.clone(),
        ));
        let evicted_approvals = Arc::clone(&approvals);
        let expected_bot_id = bot_cfg.bot_id.clone();
        providers.pool.set_eviction_hook(move |evicted_bot, chat_id| {
            if evicted_bot == expected_bot_id {
                evicted_approvals.clear_session_rules(chat_id);
            }
        });

        Ok(Arc::new(Self {
            bot_id: bot_cfg.bot_id.clone(),
            bot_dir: bot_cfg.bot_dir.clone(),
            memory_dir: bot_cfg.memory_dir.clone(),
            db,
            providers,
            wakeups,
            secrets,
            repositories,
            approvals,
            approval_sink,
            frozen_prefix_cache: StdMutex::new(HashMap::new()),
            chat_locks: Mutex::new(HashMap::new()),
            active_turns: Mutex::new(HashMap::new()),
            closing: AtomicBool::new(false),
        }))
    }

    pub fn get_approvals(&self, chat_id: &str) -> CoreResult<ChatApprovalsResponse> {
        let cid = chat_id.trim();
        if cid.is_empty() {
            return Err(CoreError::InvalidInput("chat_id must not be empty".to_string()));
        }
        let last_seq = self.db.latest_event_seq(cid).unwrap_or(0);
        let approvals = self.approvals.list_pending(cid);
        Ok(ChatApprovalsResponse {
            ok: true,
            chat_id: cid.to_string(),
            last_seq,
            approvals,
        })
    }

    pub fn decide_approval(&self, req: &DecideApprovalRequest) -> CoreResult<DecideApprovalResponse> {
        let (cfg, config_error) = self.providers.model_runtime_snapshot();
        let effective_mode = if config_error.is_some() {
            PermissionMode::None
        } else {
            effective_permission_mode(&self.bot_id, "user", "claude", cfg.permission_mode)
        };
        if effective_mode == PermissionMode::None {
            self.approvals.downgrade_all();
            return Err(CoreError::Conflict {
                code: "mode_downgrade",
                message: "Permission mode changed to none".to_string(),
            });
        }
        self.approvals.decide(req)
    }

    pub fn get_permissions(&self) -> PermissionsResponse {
        let cfg = self.providers.model_config_snapshot();
        let effective_mode = if self.bot_id == "main" {
            cfg.permission_mode
        } else {
            PermissionMode::None
        };
        let extra_allowed_tools = if self.bot_id == "main" {
            cfg.extra_allowed_tools
        } else {
            Vec::new()
        };
        PermissionsResponse {
            ok: true,
            bot_id: self.bot_id.clone(),
            permission_mode: effective_mode,
            approval_timeout_ms: cfg.approval_timeout_ms,
            extra_allowed_tools,
            supported_providers: vec!["claude".to_string(), "claude-carbon".to_string()],
        }
    }

    pub fn set_permission_mode(&self, mode: PermissionMode) -> CoreResult<PermissionsResponse> {
        validate_bot_permission_mode(&self.bot_id, mode)?;
        let prev_mode = self.providers.model_config_snapshot().permission_mode;
        let (saved, _rollback) = write_permission_mode(&self.bot_dir, &self.bot_id, mode)?;
        self.providers.set_permission_mode_cached(saved)?;
        if saved == PermissionMode::None {
            self.approvals.downgrade_all();
        } else if prev_mode == PermissionMode::Auto && saved == PermissionMode::Ask {
            self.approvals.clear_all_session_rules();
        }
        Ok(self.get_permissions())
    }

    pub fn notify_wakeups(&self) {
        let _ = self.wakeups.send(());
    }

    fn load_compiled_memory_snapshot_with_hook<F>(
        &self,
        chat: &ChatRow,
        mut after_file_read: F,
    ) -> (FrozenPrefixDbSnapshot, Option<String>, String, String, String)
    where
        F: FnMut(usize),
    {
        const MAX_DRIFT_RETRIES: usize = 3;
        let fallback_db_snap = FrozenPrefixDbSnapshot {
            frozen_memory_epoch: chat.frozen_memory_epoch,
            context_epoch: chat.context_epoch,
            scope_repo: chat.scope_repo.clone(),
            published_rev: PublishedMemoryRev::Unset,
            scoped_private_items: Vec::new(),
        };

        for attempt in 0..MAX_DRIFT_RETRIES {
            let (db_snap, canonical_repo) = match self.db.read_frozen_prefix_snapshot(
                chat,
                |repo, space| self.repositories.resolve(repo.or(space)),
                30,
            ) {
                Ok(v) => v,
                Err(err) => {
                    eprintln!(
                        "[herdr-bot] failed to read frozen prefix DB snapshot for bot={} chat={}: {err}",
                        self.bot_id, chat.chat_id
                    );
                    return (
                        fallback_db_snap,
                        None,
                        String::new(),
                        String::new(),
                        String::new(),
                    );
                }
            };

            let (published_rev, view_root) = match &db_snap.published_rev {
                PublishedMemoryRev::Active(rev) => {
                    let dir = self.memory_dir.join(".published").join(rev);
                    let dir_ok = fs::symlink_metadata(&dir)
                        .is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir());
                    if !dir_ok {
                        if attempt + 1 < MAX_DRIFT_RETRIES {
                            continue;
                        }
                        eprintln!(
                            "[herdr-bot] published memory revision directory missing after retries for bot={}: {rev}",
                            self.bot_id
                        );
                        return (db_snap, None, String::new(), String::new(), String::new());
                    }
                    (Some(rev.clone()), dir)
                }
                PublishedMemoryRev::Unset => (None, self.memory_dir.clone()),
                PublishedMemoryRev::Invalid(raw) => {
                    eprintln!(
                        "[herdr-bot] ignoring invalid memory_published_rev cursor for bot={}: {raw}",
                        self.bot_id
                    );
                    return (db_snap, None, String::new(), String::new(), String::new());
                }
            };

            let index_path = compiled_memory_index_path(&view_root, &self.bot_id);
            let (global_md, global_hash) = read_verified_compiled_file(
                &self.memory_dir,
                &index_path,
                MAX_SCOPED_MEMORY_FILE_CHARS,
            )
            .unwrap_or_else(|| (String::new(), None));
            let knowledge_md = canonical_repo
                .as_deref()
                .and_then(|repo| {
                    read_verified_compiled_file(
                        &self.memory_dir,
                        &compiled_repo_knowledge_path(&view_root, repo),
                        MAX_SCOPED_MEMORY_FILE_CHARS,
                    )
                    .map(|(text, _)| text)
                })
                .unwrap_or_default();
            let user_path = view_root.join("USER.md");
            let raw_user = read_verified_compiled_file(
                &self.memory_dir,
                &user_path,
                MAX_SCOPED_MEMORY_FILE_CHARS,
            )
            .map(|(text, _)| text)
            .unwrap_or_default();

            after_file_read(attempt);

            // Post-read consistency check: verify `memory_published_rev` did not drift
            // and the `.published/<rev>` directory was not concurrently pruned while reading.
            let after_rev = self.db.read_published_memory_rev();
            let rev_drifted = match after_rev {
                Ok(ref current) => current != &db_snap.published_rev,
                Err(err) => {
                    eprintln!(
                        "[herdr-bot] post-read memory_published_rev check failed for bot={}: {err}",
                        self.bot_id
                    );
                    true
                }
            };
            let dir_vanished = matches!(db_snap.published_rev, PublishedMemoryRev::Active(_))
                && !fs::symlink_metadata(&view_root)
                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir());
            if rev_drifted || dir_vanished {
                if attempt + 1 < MAX_DRIFT_RETRIES {
                    continue;
                }
                eprintln!(
                    "[herdr-bot] memory_published_rev drifted across {MAX_DRIFT_RETRIES} attempts for bot={}; failing closed",
                    self.bot_id
                );
                return (db_snap, None, String::new(), String::new(), String::new());
            }

            let composed = if canonical_repo.is_some() {
                let mut parts: Vec<String> = db_snap
                    .scoped_private_items
                    .iter()
                    .map(|(item_id, title, content_md, verified_level)| {
                        format!(
                            "- [{verified_level}] {} — {} ({item_id})",
                            compact_compiled_item_text(title),
                            compact_compiled_item_text(content_md)
                        )
                    })
                    .collect();
                if !knowledge_md.is_empty() {
                    parts.push(knowledge_md);
                }
                compose_memory_snapshot(&global_md, &parts.join("\n"))
            } else {
                compose_memory_snapshot(&global_md, "")
            };

            let compiled_hash = if composed.is_empty() {
                String::new()
            } else if let Some(after_prefix) = composed.strip_prefix(CONTENT_HASH_PREFIX)
                && let Some((h, _)) = after_prefix.split_once(" -->")
                && is_sha256_hex(h)
            {
                h.to_string()
            } else {
                global_hash.unwrap_or_else(|| sha256_hex(composed.as_bytes()))
            };

            let user: String = strip_legacy_user_sections(&raw_user)
                .chars()
                .take(MAX_USER_PROFILE_CHARS)
                .collect();

            return (db_snap, published_rev, composed, compiled_hash, user);
        }

        (
            fallback_db_snap,
            None,
            String::new(),
            String::new(),
            String::new(),
        )
    }

    pub fn get_frozen_prefix(&self, chat: &ChatRow) -> FrozenPrefixSnapshot {
        self.get_frozen_prefix_with_hook(chat, |_| {})
    }

    fn get_frozen_prefix_with_hook<F>(
        &self,
        chat: &ChatRow,
        after_file_read: F,
    ) -> FrozenPrefixSnapshot
    where
        F: FnMut(usize),
    {
        let (db_snap, published_rev, compiled_md, compiled_hash, user) =
            self.load_compiled_memory_snapshot_with_hook(chat, after_file_read);
        let user_hash = if user.is_empty() {
            String::new()
        } else {
            sha256_hex(user.as_bytes())
        };

        let cache_key = format!("{}:{}", chat.bot_id, chat.chat_id);
        if let Ok(cache) = self.frozen_prefix_cache.lock()
            && let Some(snap) = cache.get(&cache_key)
            && snap.epoch == db_snap.frozen_memory_epoch
            && snap.context_epoch == db_snap.context_epoch
            && snap.scope_repo == db_snap.scope_repo
            && snap.published_rev == published_rev
            && snap.compiled_hash == compiled_hash
            && snap.user_hash == user_hash
        {
            return snap.clone();
        }

        let soul = match read_bot_file_under(&self.bot_dir, &self.bot_dir.join("SOUL.md")) {
            Ok(Some(text)) => text,
            Ok(None) => String::new(),
            Err(err) => {
                eprintln!(
                    "[herdr-bot] blocked unsafe SOUL.md read for bot={}: {err}",
                    self.bot_id
                );
                String::new()
            }
        };
        let local_memory = match read_bot_file_under(&self.bot_dir, &self.bot_dir.join("MEMORY.md"))
        {
            Ok(Some(text)) => text,
            Ok(None) => String::new(),
            Err(err) => {
                eprintln!(
                    "[herdr-bot] blocked unsafe bot MEMORY.md read for bot={}: {err}",
                    self.bot_id
                );
                String::new()
            }
        };
        let local_trimmed = local_memory.trim();
        let memory = if !compiled_md.is_empty() {
            if local_trimmed.is_empty() || local_trimmed == compiled_md.trim() {
                compiled_md
            } else {
                format!("{local_trimmed}\n\n{compiled_md}")
            }
        } else {
            local_memory
        };

        let content =
            build_frozen_prefix_text(&soul, &memory, &user, db_snap.frozen_memory_epoch);
        let hash = sha256_hex(content.as_bytes());
        let snap = FrozenPrefixSnapshot {
            epoch: db_snap.frozen_memory_epoch,
            context_epoch: db_snap.context_epoch,
            scope_repo: db_snap.scope_repo,
            published_rev,
            compiled_hash,
            user_hash,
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
        if self.closing.load(Ordering::Acquire) {
            return Ok(());
        }
        // Best-effort warmup: bail immediately if a turn is already active on this chat.
        {
            let active = self.active_turns.lock().await;
            if active
                .values()
                .any(|h| h.chat_id == chat_id && !h.finished.load(Ordering::Acquire))
            {
                return Ok(());
            }
        }

        // Serialize warmup under the same per-chat lock as `clear_chat_context` & `execute_turn`.
        let chat_lock = self.chat_lock(chat_id).await;
        let Ok(_serial_guard) = chat_lock.try_lock() else {
            return Ok(());
        };
        if self.closing.load(Ordering::Acquire) {
            return Ok(());
        }
        {
            let active = self.active_turns.lock().await;
            if active
                .values()
                .any(|h| h.chat_id == chat_id && !h.finished.load(Ordering::Acquire))
            {
                return Ok(());
            }
        }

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
        let expected_ctx_epoch = prefix.context_epoch;
        let expected_mem_epoch = prefix.epoch;
        let expected_rev = prefix.published_rev.clone();

        let db_check = self.db.clone();
        let chat_id_owned = chat.chat_id.clone();
        self.providers
            .warm_chat_checked(
                chat_id,
                expected_ctx_epoch,
                &prefix.content,
                &prefix.hash,
                move || {
                    db_check
                        .read_chat_memory_state(&chat_id_owned)
                        .ok()
                        .flatten()
                        .is_some_and(|cur| {
                            let rev_ok = match cur.published_rev {
                                PublishedMemoryRev::Active(ref r) => {
                                    expected_rev.as_deref() == Some(r.as_str())
                                }
                                PublishedMemoryRev::Unset => expected_rev.is_none(),
                                PublishedMemoryRev::Invalid(_) => false,
                            };
                            cur.context_epoch == expected_ctx_epoch
                                && cur.frozen_memory_epoch == expected_mem_epoch
                                && rev_ok
                        })
                },
            )
            .await;
        Ok(())
    }

    fn is_current_prefix(&self, chat_id: &str, prefix: &FrozenPrefixSnapshot) -> bool {
        let Ok(Some(cur)) = self.db.read_chat_memory_state(chat_id) else {
            return false;
        };
        let rev_ok = match cur.published_rev {
            PublishedMemoryRev::Active(ref r) => {
                prefix.published_rev.as_deref() == Some(r.as_str())
            }
            PublishedMemoryRev::Unset => prefix.published_rev.is_none(),
            PublishedMemoryRev::Invalid(_) => false,
        };
        cur.frozen_memory_epoch == prefix.epoch
            && cur.context_epoch == prefix.context_epoch
            && cur.scope_repo == prefix.scope_repo
            && rev_ok
    }

    fn load_consistent_prefix_and_recall(
        &self,
        chat: &ChatRow,
        turn_kind: &str,
        user_text: &str,
        context_refs: &[ContextRef],
    ) -> CoreResult<(FrozenPrefixSnapshot, Vec<MemorySearchHit>)> {
        self.load_consistent_prefix_and_recall_with_hook(
            chat,
            turn_kind,
            user_text,
            context_refs,
            |_| {},
        )
    }

    /// Loads the frozen memory prefix and dynamic recalled memories consistently, re-checking
    /// `(frozen_memory_epoch, context_epoch, scope_repo, memory_published_rev)` after recall and
    /// retrying both reads up to 3 times if a memory publication landed in between
    /// (100% aligned with TS `src/chat/brain.ts:665-672`).
    fn load_consistent_prefix_and_recall_with_hook<F>(
        &self,
        chat: &ChatRow,
        turn_kind: &str,
        user_text: &str,
        context_refs: &[ContextRef],
        mut between_prefix_and_recall: F,
    ) -> CoreResult<(FrozenPrefixSnapshot, Vec<MemorySearchHit>)>
    where
        F: FnMut(usize),
    {
        const MAX_MEMORY_READ_ATTEMPTS: usize = 3;
        for attempt in 0..MAX_MEMORY_READ_ATTEMPTS {
            let prefix = self.get_frozen_prefix(chat);
            between_prefix_and_recall(attempt);
            let recalled_memories = if turn_kind == "run_summary" {
                Vec::new()
            } else {
                let repo_from_ref = context_refs
                    .iter()
                    .find(|r| matches!(r.kind, ContextRefKind::Repo | ContextRefKind::Space))
                    .map(|r| r.id.as_str());
                let repo_hint = repo_from_ref
                    .or(prefix.scope_repo.as_deref())
                    .or(chat.scope_space_id.as_deref());
                let canonical_repo = self.repositories.resolve(repo_hint);
                let repo_slug = scope_label(repo_hint);
                let access = MemoryAccess {
                    bot_id: &self.bot_id,
                    allowed_repo_ids: self.repositories.ids.as_deref(),
                };
                self.db
                    .with_conn(|conn| {
                        search_memory_in(
                            conn,
                            &MemorySearchOptions {
                                query: user_text,
                                repo_slug,
                                canonical_repo_id: canonical_repo.as_deref(),
                                limit: 5,
                                only_repo: false,
                                pitfalls_only: false,
                            },
                            &access,
                            &self.secrets,
                        )
                    })
                    .unwrap_or_else(|err| {
                        eprintln!(
                            "[herdr-bot] memory recall failed for bot={} chat={}: {err}",
                            self.bot_id, chat.chat_id
                        );
                        Vec::new()
                    })
            };

            if self.is_current_prefix(&chat.chat_id, &prefix) {
                return Ok((prefix, recalled_memories));
            }
        }
        Err(CoreError::Conflict {
            code: "memory_publication_drifted",
            message: "Memory publication changed during recall".to_string(),
        })
    }

    pub async fn clear_chat_context(&self, chat_id: &str) -> CoreResult<ChatClearResponse> {
        if self.closing.load(Ordering::Acquire) {
            return Err(CoreError::Unavailable {
                code: "brain_stopping",
                message: "Daemon is shutting down".to_string(),
            });
        }

        let has_in_memory_turn = {
            let active = self.active_turns.lock().await;
            active
                .values()
                .any(|h| h.chat_id == chat_id && !h.finished.load(Ordering::Acquire))
        };
        if has_in_memory_turn && self.db.has_running_or_queued_user_turn(chat_id)? {
            return Err(CoreError::Conflict {
                code: "turn_in_progress",
                message: format!(
                    "Turn in progress for chat {chat_id}. Stop it before clearing context."
                ),
            });
        }

        // Wait cleanly for any concurrent `warm_chat` (or finishing turn teardown) holding
        // `chat_lock`, then re-check active/running turns inside the serialized boundary.
        let chat_lock = self.chat_lock(chat_id).await;
        let _serial_guard = chat_lock.lock().await;

        {
            let active = self.active_turns.lock().await;
            if active
                .values()
                .any(|h| h.chat_id == chat_id && !h.finished.load(Ordering::Acquire))
            {
                return Err(CoreError::Conflict {
                    code: "turn_in_progress",
                    message: format!(
                        "Turn in progress for chat {chat_id}. Stop it before clearing context."
                    ),
                });
            }
        }

        let response = self
            .db
            .clear_chat_context(chat_id, Some(&self.bot_id), &self.secrets)?;

        let cache_key = format!("{}:{}", self.bot_id, response.chat_id);
        if let Ok(mut cache) = self.frozen_prefix_cache.lock() {
            cache.remove(&cache_key);
        }

        self.approvals.clear_session_rules(&response.chat_id);
        self.providers
            .pool
            .invalidate(&response.chat_id, &self.bot_id)
            .await;

        Ok(response)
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

        let response = SendChatResponse {
            ok: true,
            chat_id: Some(chat.chat_id.clone()),
            turn_id: Some(turn.turn_id.clone()),
            status: Some("queued".to_string()),
            duplicate: Some(false),
        };
        self.schedule_turn(chat, turn, context_refs, Some(selection)).await;
        Ok(response)
    }

    pub(crate) async fn wake_summary_turns(self: &Arc<Self>) -> CoreResult<()> {
        for turn in self.db.queued_summary_turns(&self.bot_id)? {
            if let Some(chat) = self.db.get_chat(&turn.chat_id)? {
                self.schedule_turn(chat, turn, Vec::new(), None).await;
            }
        }
        Ok(())
    }

    async fn schedule_turn(
        self: &Arc<Self>, chat: ChatRow, turn: ChatTurnRecord, context_refs: Vec<ContextRef>,
        selection: Option<(String, String, String, Option<u64>)>,
    ) {
        let handle = Arc::new(ActiveTurnHandle {
            chat_id: chat.chat_id.clone(),
            turn_id: turn.turn_id.clone(),
            cancel: CancelToken::new(),
            user_cancelled: Arc::new(AtomicBool::new(false)),
            done: Arc::new(Notify::new()),
            finished: Arc::new(AtomicBool::new(false)),
        });

        {
            let mut active = self.active_turns.lock().await;
            if self.closing.load(Ordering::Acquire) || active.contains_key(&turn.turn_id) {
                return;
            }
            active.insert(turn.turn_id.clone(), Arc::clone(&handle));
        }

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
            self.approvals
                .cancel_turn(&handle.turn_id, ApprovalResolutionReason::Cancelled);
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
            && matches!(turn.status.as_str(), "queued" | "running" | "needs_you")
        {
            self.approvals
                .cancel_turn(tid, ApprovalResolutionReason::Cancelled);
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
        self.approvals
            .cancel_all(ApprovalResolutionReason::Cancelled);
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
        mut user_text: String,
        context_refs: Vec<ContextRef>,
        selection: Option<(String, String, String, Option<u64>)>,
        handle: Arc<ActiveTurnHandle>,
    ) {
        let Ok(Some(latest)) = self.db.get_turn(&turn_id) else {
            return;
        };
        if latest.status != "queued" {
            return;
        }
        let chat = self.db.get_chat(&chat.chat_id).ok().flatten().unwrap_or(chat);

        let started_at = now_ms();
        let summary = if turn_kind == "run_summary" {
            match self.db.claim_summary(&self.bot_id, &turn_id, started_at, &self.secrets) {
                Ok(Some(claim)) => {
                    user_text.clone_from(&claim.prompt);
                    Some(claim)
                }
                Ok(None) => return,
                Err(err) => {
                    eprintln!("[herdr-bot] Could not claim Run summary: {err}");
                    return;
                }
            }
        } else {
            if self.db.update_turn_status(&turn_id, "running", Some(started_at), None, None,
                &self.secrets).is_err() {
                return;
            }
            None
        };
        let complete = |status: &str, reply: Option<&str>, at, payload: &Value| {
            let result = if let Some(summary) = &summary {
                self.db.complete_summary(&chat.chat_id, &turn_id, summary, status, reply, at, payload, &self.secrets)
            } else {
                self.db.complete_turn_atomic(&chat.chat_id, &turn_id, status, reply, at, payload, &self.secrets).map(|_| ())
            };
            if let Err(err) = result {
                eprintln!("[herdr-bot] Could not complete turn: {err}");
            }
            self.notify_wakeups();
        };
        let selection = match selection.map(Ok).unwrap_or_else(|| {
            self.providers.resolve_turn_selection(&ModelSelectionPatch::default())
        }) {
            Ok(selection) => selection,
            Err(err) => {
                let at = now_ms();
                let selection = self.providers.active_selection();
                complete("failed", None, at, &json!({"status": "failed", "error": err.to_string(),
                    "provider": selection.provider, "model": selection.model,
                    "duration_ms": at.saturating_sub(started_at), "recalled_count": 0}));
                return;
            }
        };
        let (mut active_provider, mut active_model, requested_effort, timeout_ms) = selection;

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
            complete("interrupted", None, now, &done_payload);
            return;
        }

        let (prefix, recalled_memories) = match self.load_consistent_prefix_and_recall(
            &chat,
            &turn_kind,
            &user_text,
            &context_refs,
        ) {
            Ok(pair) => pair,
            Err(err) => {
                let now = now_ms();
                let done_payload = json!({
                    "status": "failed",
                    "error": err.to_string(),
                    "provider": active_provider,
                    "model": active_model,
                    "duration_ms": now.saturating_sub(started_at),
                    "recalled_count": 0,
                });
                complete("failed", None, now, &done_payload);
                return;
            }
        };
        let recalled_count = recalled_memories.len();

        let (history, previous_turn_id, history_turn_ids) = if turn_kind == "run_summary" {
            (Vec::new(), None, Vec::new())
        } else {
            self.db
                .build_history(&chat.chat_id, &turn_id)
                .unwrap_or_else(|err| {
                    eprintln!(
                        "[herdr-bot] build_history failed for bot={} chat={}: {err}",
                        self.bot_id, chat.chat_id
                    );
                    (Vec::new(), None, Vec::new())
                })
        };

        let request = ModelStreamRequest {
            chat_id: chat.chat_id.clone(),
            turn_id: turn_id.clone(),
            turn_kind: turn_kind.clone(),
            frozen_prefix: prefix.content.clone(),
            frozen_prefix_hash: prefix.hash.clone(),
            dynamic_context: build_dynamic_context_text(&context_refs, &recalled_memories),
            history,
            history_turn_ids,
            previous_turn_id,
            user_text: user_text.clone(),
            effort: (!requested_effort.is_empty()).then(|| requested_effort.clone()),
        };

        let (chunk_tx, mut chunk_rx) = mpsc::unbounded_channel::<ModelStreamChunk>();
        let providers_ref = Arc::clone(&self.providers);
        let provider_name = active_provider.clone();
        let model_name = active_model.clone();
        let effort_name = requested_effort.clone();
        let ctx_epoch = prefix.context_epoch;
        let cancel_clone = handle.cancel.clone();
        let refs_clone = context_refs.clone();
        let model_cfg_for_turn = self.providers.model_config_snapshot();
        self.approval_sink
            .set_turn_meta(&turn_id, &active_provider, &active_model);
        let control_handler: Arc<dyn ControlRequestHandler> = Arc::new(BrokerControlHandler {
            broker: Arc::clone(&self.approvals),
            timeout_ms: model_cfg_for_turn.approval_timeout_ms,
            summarize: summary.is_some(),
        });

        let stream_task = tokio::spawn(async move {
            providers_ref
                .stream_turn_with_approvals(
                    &provider_name,
                    &model_name,
                    &effort_name,
                    ctx_epoch,
                    &request,
                    &refs_clone,
                    &cancel_clone,
                    Some(&control_handler),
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
        let turn_deadline: Option<tokio::time::Instant> =
            timeout_ms.map(|ms| tokio::time::Instant::now() + Duration::from_millis(ms));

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
            let sleep_turn = async {
                match turn_deadline {
                    Some(dl) => tokio::time::sleep_until(dl).await,
                    None => std::future::pending::<()>().await,
                }
            };
            let sleep_thinking = async {
                match thinking_deadline {
                    Some(dl) => tokio::time::sleep_until(dl).await,
                    None => std::future::pending::<()>().await,
                }
            };

            tokio::select! {
                _ = sleep_turn, if !timed_out => {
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
                            self.approval_sink
                                .set_turn_meta(&turn_id, &active_provider, &active_model);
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
        self.approvals.cancel_turn(
            &turn_id,
            if handle.user_cancelled.load(Ordering::Acquire) {
                ApprovalResolutionReason::Cancelled
            } else {
                ApprovalResolutionReason::ProcessExit
            },
        );
        self.approval_sink.clear_turn_meta(&turn_id);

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
                complete("succeeded", Some(&reply_md), completed_at, &base_payload);
                // Explicitly invalidate the persistent CLI hot slot when a run_summary completes
                // so the next user turn always reloads history including the new summary.
                if turn_kind == "run_summary" {
                    self.providers
                        .pool
                        .invalidate(&chat.chat_id, &self.bot_id)
                        .await;
                }
            }
            Err(StreamError::Cancelled) | Ok(()) => {
                let (status, err_msg) = if timed_out {
                    (
                        "failed",
                        format!("Turn timed out after {} ms", timeout_ms.unwrap_or(0)),
                    )
                } else if handle.user_cancelled.load(Ordering::Acquire) {
                    ("interrupted", "Cancelled by user".to_string())
                } else {
                    ("interrupted", "Turn interrupted".to_string())
                };
                if let Some(obj) = base_payload.as_object_mut() {
                    obj.insert("status".to_string(), json!(status));
                    obj.insert("error".to_string(), json!(err_msg));
                }
                complete(status, None, completed_at, &base_payload);
            }
            Err(StreamError::Failed(err_msg)) => {
                let clean = redact_text(&err_msg, &self.secrets);
                if let Some(obj) = base_payload.as_object_mut() {
                    obj.insert("status".to_string(), json!("failed"));
                    obj.insert("error".to_string(), json!(clean));
                }
                complete("failed", None, completed_at, &base_payload);
            }
        }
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
    use herdr_bot_protocol::ChatMessage;

    fn timeout_test_engine(root: &Path, bot_toml: &str) -> Arc<BrainEngine> {
        let config_dir = root.join("config");
        let bot_dir = config_dir.join("bots/main");
        fs::create_dir_all(&bot_dir).unwrap();
        fs::write(bot_dir.join("bot.toml"), bot_toml).unwrap();

        let core = CoreConfig {
            state_dir: root.join("state"),
            config_dir,
            cwd: root.to_path_buf(),
            env: BTreeMap::from([
                ("HOME".into(), root.display().to_string()),
                ("PATH".into(), root.join("bin").display().to_string()),
            ]),
        };
        let (wakeups, _) = broadcast::channel(16);
        BotRuntimeManager::new(core, DbHandle::open_in_memory().unwrap(), wakeups)
            .get_or_init("main")
            .unwrap()
    }

    #[test]
    fn resolve_turn_selection_uses_no_timeout_for_cli_and_auto() {
        let root = std::env::temp_dir().join(format!("herdr-cli-selection-{}", uuid::Uuid::new_v4()));
        let engine = timeout_test_engine(
            &root,
            r#"
allow_shell_launcher = false
[model]
timeout_ms = 180000
[agents.claude]
command = "/bin/sh"
"#,
        );

        for (requested, expected) in [
            ("claude", "claude"),
            ("claude-carbon", "claude-carbon"),
            ("codex", "codex"),
            ("agy", "agy"),
            ("antigravity", "agy"),
            ("gemini", "gemini"),
            ("auto", "claude"),
        ] {
            let (provider, _, _, timeout_ms) = engine
                .providers
                .resolve_turn_selection(&ModelSelectionPatch {
                    provider: Some(requested.to_string()),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(provider, expected, "requested provider: {requested}");
            assert_eq!(timeout_ms, None, "requested provider: {requested}");
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resolve_turn_selection_hot_reloads_timeout_for_non_cli_engines() {
        let root = std::env::temp_dir().join(format!("herdr-timeout-reload-{}", uuid::Uuid::new_v4()));
        let engine = timeout_test_engine(
            &root,
            "[model]\nprovider = \"deterministic\"\ntimeout_ms = 50\n",
        );
        let bot_toml = engine.bot_dir.join("bot.toml");
        let assert_timeout = |expected| {
            for provider in ["deterministic", "gateway"] {
                let (_, _, _, timeout_ms) = engine
                    .providers
                    .resolve_turn_selection(&ModelSelectionPatch {
                        provider: Some(provider.to_string()),
                        ..Default::default()
                    })
                    .unwrap();
                assert_eq!(timeout_ms, expected, "provider: {provider}");
            }
        };

        assert_timeout(Some(50));
        fs::write(&bot_toml, "[model]\nprovider = \"deterministic\"\ntimeout_ms = 0\n").unwrap();
        assert_timeout(None);
        fs::write(&bot_toml, "[model]\nprovider = \"deterministic\"\ntimeout_ms = 180000\n").unwrap();
        assert_timeout(Some(180_000));

        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn cli_turn_outlives_bot_timeout_and_can_be_cancelled() {
        let root = std::env::temp_dir().join(format!("herdr-cli-timeout-{}", uuid::Uuid::new_v4()));
        let engine = timeout_test_engine(
            &root,
            r#"
allow_shell_launcher = false
[model]
provider = "gemini"
timeout_ms = 50
[agents.gemini]
argv = ["/bin/sh", "mock-gemini.sh"]
"#,
        );
        fs::write(
            root.join("mock-gemini.sh"),
            r#"
prompt=$(/bin/cat)
/bin/sleep 0.18
case "$prompt" in
    *"cancel this turn")
        printf '%s\n' '{"type":"tool_use","tool_id":"wait","tool_name":"mock_wait"}'
        exec /bin/sleep 10
        ;;
esac
printf '%s\n' '{"type":"result","status":"success","response":"mock reply"}'
"#,
        )
        .unwrap();

        let chat_id = "timeout-chat";
        let enqueue = async |text: &str| {
            engine
                .enqueue_turn(SendChatInput {
                    chat_id: chat_id.to_string(),
                    channel: "herdr_local".to_string(),
                    external_thread_id: None,
                    message: ChatMessage {
                        client_msg_id: text.to_string(),
                        text: text.to_string(),
                        scope_space_id: None,
                        scope_repo: None,
                        context_refs: Vec::new(),
                        model_selection: ModelSelectionPatch::default(),
                    },
                })
                .await
                .unwrap()
                .turn_id
                .unwrap()
        };
        let wait_for_event = async |turn_id: &str, kind: &str| {
            let mut wakeups = engine.wakeups.subscribe();
            loop {
                let page = engine.db.list_events_after(Some(chat_id), 0, 100).unwrap();
                if let Some(event) = page.events.into_iter().find(|event| {
                    event.kind == kind && event.turn_id.as_deref() == Some(turn_id)
                }) {
                    return event;
                }
                wakeups.recv().await.unwrap();
            }
        };

        let completed_id = enqueue("finish this turn").await;
        let done = tokio::time::timeout(
            Duration::from_secs(3),
            wait_for_event(&completed_id, "turn_done"),
        )
        .await
        .expect("the delayed CLI reply should complete");
        assert_eq!(done.payload["status"], "succeeded");
        assert_eq!(done.payload["reply_md"], "mock reply");

        let interrupted_id = enqueue("cancel this turn").await;
        tokio::time::timeout(
            Duration::from_secs(3),
            wait_for_event(&interrupted_id, "tool_event"),
        )
        .await
        .expect("the CLI should be running its tool before cancellation");
        let done = tokio::time::timeout(Duration::from_secs(1), async {
            let cancelled = engine.cancel_turn(chat_id, Some(&interrupted_id)).await.unwrap();
            assert!(cancelled.cancelled);
            wait_for_event(&interrupted_id, "turn_done").await
        })
        .await
        .expect("cancel_turn should interrupt the CLI while its tool is running");
        assert_eq!(done.payload["status"], "interrupted");
        assert_eq!(done.payload["error"], "Cancelled by user");
        assert_eq!(engine.db.get_turn(&interrupted_id).unwrap().unwrap().status, "interrupted");

        engine.shutdown().await;
        fs::remove_dir_all(&root).unwrap();
    }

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

    #[test]
    fn build_dynamic_context_enforces_6000_char_utf8_budget_and_keeps_episode_ids() {
        let big_cjk = "中文长记忆摘要内容包含大量上下文细节用于测试字符级安全截断".repeat(120);
        let memories: Vec<MemorySearchHit> = (0..12)
            .map(|idx| MemorySearchHit {
                episode_id: format!("ep_big_{idx}"),
                memory_item_id: None,
                md_path: format!("episodes/ep_big_{idx}.md"),
                repo_slug: Some("herdr-bot".to_string()),
                title: format!("第{idx}条超长标题{}", "标".repeat(200)),
                verified_level: "verified".to_string(),
                summary_md: big_cjk.clone(),
                pitfalls_md: None,
                user_corrections: vec![],
                score: 10.0 - idx as f64,
                created_at: 1000 + idx as u64,
            })
            .collect();

        let rendered = build_dynamic_context_text(&[], &memories);
        assert!(rendered.starts_with("### Recalled Memory\n"));
        let char_len = rendered.chars().count();
        assert!(
            char_len <= MAX_RECALLED_MEMORY_CHARS,
            "recalled memory exceeded 6000 char budget: {char_len}"
        );
        assert!(rendered.contains("ep_big_0"));
        assert!(rendered.contains("ep_big_1"));
        assert!(rendered.contains('…'));
    }

    #[test]
    fn provider_registry_prefers_dot_mcp_json_with_fallback_to_mcp_json() {
        let root = std::env::temp_dir().join(format!("herdr-mcp-test-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::new(),
        };
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();

        // 1. Neither file exists -> None.
        let reg0 = ProviderRegistry::from_bot_config(&core, &bot_cfg, &desc).unwrap();
        assert!(reg0.mcp_config_path.is_none());

        // 2. Only legacy mcp.json exists -> fallback picks mcp.json.
        let legacy = bot_cfg.bot_dir.join("mcp.json");
        fs::write(&legacy, "{}").unwrap();
        let reg1 = ProviderRegistry::from_bot_config(&core, &bot_cfg, &desc).unwrap();
        assert_eq!(reg1.mcp_config_path.as_deref(), Some(legacy.as_path()));

        // 3. Both .mcp.json and mcp.json exist -> prefers .mcp.json.
        let dot_mcp = bot_cfg.bot_dir.join(".mcp.json");
        fs::write(&dot_mcp, "{}").unwrap();
        let reg2 = ProviderRegistry::from_bot_config(&core, &bot_cfg, &desc).unwrap();
        assert_eq!(reg2.mcp_config_path.as_deref(), Some(dot_mcp.as_path()));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn brain_clear_chat_context_invalidates_frozen_prefix_cache_and_evicts_pool() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("herdr-clear-brain-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();

        let mock_codex = bin_dir.join("mock-codex.py");
        fs::write(
            &mock_codex,
            r#"#!/usr/bin/env python3
import json, os, sys
pid = os.getpid()
for raw in sys.stdin:
    raw = raw.strip()
    if not raw: continue
    msg = json.loads(raw)
    m, rid = msg.get("method", ""), msg.get("id")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"serverInfo":{"name":"mock"}}}), flush=True)
    elif m == "thread/start":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"thread":{"id":f"t_{pid}"},"model":"m1"}}), flush=True)
"#,
        )
        .unwrap();
        fs::set_permissions(&mock_codex, fs::Permissions::from_mode(0o755)).unwrap();

        let main_bot_dir = config_dir.join("bots/main");
        fs::create_dir_all(&main_bot_dir).unwrap();
        fs::write(
            main_bot_dir.join("bot.toml"),
            format!(
                "[model]\nprovider = \"codex\"\nmodel = \"m1\"\n\n[agents.codex]\ncommand = \"{}\"\n",
                mock_codex.display()
            ),
        )
        .unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::from([
                ("HOME".into(), root.display().to_string()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ]),
        };
        let db = DbHandle::open_in_memory().unwrap();
        let (wakeups, _) = broadcast::channel(16);
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db.clone(), wakeups).unwrap();

        // Warm chat -> populates frozen_prefix_cache AND spawns persistent CLI process.
        engine.warm_chat("default").await.unwrap();
        assert!(
            engine
                .providers
                .pool
                .active_pid_for_chat("main", "default")
                .await
                .is_some(),
            "warm_chat should spawn a persistent process"
        );
        assert!(
            engine
                .frozen_prefix_cache
                .lock()
                .unwrap()
                .contains_key("main:default"),
            "frozen prefix cache should hold main:default"
        );

        // Clear chat context -> bumps epoch, invalidates frozen_prefix_cache, and evicts CLI slot!
        let cleared = engine.clear_chat_context("default").await.unwrap();
        assert_eq!(cleared.context_epoch, 2);
        assert_eq!(cleared.frozen_memory_epoch, 2);
        assert!(
            engine
                .providers
                .pool
                .active_pid_for_chat("main", "default")
                .await
                .is_none(),
            "clear_chat_context must immediately evict persistent CLI slot"
        );
        assert!(
            !engine
                .frozen_prefix_cache
                .lock()
                .unwrap()
                .contains_key("main:default"),
            "clear_chat_context must invalidate frozen prefix cache"
        );

        engine.shutdown().await;
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn frozen_prefix_loads_verified_compiled_memory_view_and_rejects_corrupted_hash() {
        let root = std::env::temp_dir().join(format!("herdr-compiled-mem-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::new(),
        };
        let db = DbHandle::open_in_memory().unwrap();
        let (wakeups, _) = broadcast::channel(16);
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db.clone(), wakeups).unwrap();

        let chat = db
            .ensure_chat(
                EnsureChatParams {
                    chat_id: "default",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                &[],
            )
            .unwrap();

        // 1. Write a valid compiled memory/MEMORY.md with matching content_hash.
        fs::create_dir_all(&bot_cfg.memory_dir).unwrap();
        let body_v1 = "# MEMORY\n\n<!-- herdr-bot-compiled -->\n- [verified] Rule V1 — always verify hash (mi_1)\n<!-- /herdr-bot-compiled -->\n";
        let hash_v1 = sha256_hex(body_v1.as_bytes());
        let compiled_path = bot_cfg.memory_dir.join("MEMORY.md");
        fs::write(
            &compiled_path,
            format!("<!-- content_hash: {hash_v1} -->\n{body_v1}"),
        )
        .unwrap();

        let snap1 = engine.get_frozen_prefix(&chat);
        assert!(snap1.content.contains("Rule V1"));
        assert_eq!(snap1.compiled_hash, hash_v1);

        // 2. Recompile with updated memory_items -> new content_hash is picked up on rebuild!
        let body_v2 = "# MEMORY\n\n<!-- herdr-bot-compiled -->\n- [verified] Rule V2 — updated item (mi_2)\n<!-- /herdr-bot-compiled -->\n";
        let hash_v2 = sha256_hex(body_v2.as_bytes());
        fs::write(
            &compiled_path,
            format!("<!-- content_hash: {hash_v2} -->\n{body_v2}"),
        )
        .unwrap();

        let snap2 = engine.get_frozen_prefix(&chat);
        assert!(snap2.content.contains("Rule V2"));
        assert!(!snap2.content.contains("Rule V1"));
        assert_eq!(snap2.compiled_hash, hash_v2);
        assert_ne!(snap2.hash, snap1.hash);

        // 3. Corrupted content_hash is rejected cleanly (falls back to local MEMORY.md).
        fs::write(
            &compiled_path,
            format!("<!-- content_hash: {hash_v1} -->\n# MEMORY\nTAMPERED_PAYLOAD\n"),
        )
        .unwrap();
        let snap3 = engine.get_frozen_prefix(&chat);
        assert!(!snap3.content.contains("TAMPERED_PAYLOAD"));

        // 4. Non-main bot reads memory/bots/<bot_id>/MEMORY.md, isolated from main's MEMORY.md.
        let ops_dir = config_dir.join("bots/ops");
        fs::create_dir_all(&ops_dir).unwrap();
        fs::write(ops_dir.join("bot.toml"), "name = \"ops\"\n").unwrap();
        let ops_cfg = load_bot_config(&config_dir, &state_dir, "ops").unwrap();
        let ops_desc = describe_bot(&ops_cfg.bot_dir, "ops").unwrap();
        let (ops_wake, _) = broadcast::channel(4);
        let ops_engine = BrainEngine::new(&core, &ops_cfg, &ops_desc, db.clone(), ops_wake).unwrap();
        let ops_compiled = ops_cfg.memory_dir.join("bots/ops/MEMORY.md");
        fs::create_dir_all(ops_compiled.parent().unwrap()).unwrap();
        let ops_body = "# MEMORY\n\n<!-- herdr-bot-compiled -->\n- [verified] Ops Secret Rule (mi_ops)\n<!-- /herdr-bot-compiled -->\n";
        let ops_hash = sha256_hex(ops_body.as_bytes());
        fs::write(&ops_compiled, format!("<!-- content_hash: {ops_hash} -->\n{ops_body}")).unwrap();
        let ops_chat = db
            .ensure_chat(
                EnsureChatParams {
                    chat_id: "ops:home",
                    bot_id: Some("ops"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                &[],
            )
            .unwrap();
        let ops_snap = ops_engine.get_frozen_prefix(&ops_chat);
        assert!(ops_snap.content.contains("Ops Secret Rule"));
        assert!(!ops_snap.content.contains("Rule V2"));
        assert_eq!(ops_snap.compiled_hash, ops_hash);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn concurrent_warm_chat_and_clear_chat_context_never_publishes_stale_epoch() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("herdr-warm-clear-race-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();

        let slow_codex = bin_dir.join("slow-init-codex.py");
        fs::write(
            &slow_codex,
            r#"#!/usr/bin/env python3
import json, os, sys, time
pid = os.getpid()
for raw in sys.stdin:
    raw = raw.strip()
    if not raw: continue
    msg = json.loads(raw)
    m, rid = msg.get("method", ""), msg.get("id")
    if m == "initialize":
        time.sleep(0.15)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"serverInfo":{"name":"slow"}}}), flush=True)
    elif m == "thread/start":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"thread":{"id":f"t_{pid}"},"model":"m1"}}), flush=True)
"#,
        )
        .unwrap();
        fs::set_permissions(&slow_codex, fs::Permissions::from_mode(0o755)).unwrap();

        let main_bot_dir = config_dir.join("bots/main");
        fs::create_dir_all(&main_bot_dir).unwrap();
        fs::write(
            main_bot_dir.join("bot.toml"),
            format!(
                "[model]\nprovider = \"codex\"\nmodel = \"m1\"\n\n[agents.codex]\ncommand = \"{}\"\n",
                slow_codex.display()
            ),
        )
        .unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::from([
                ("HOME".into(), root.display().to_string()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ]),
        };
        let db = DbHandle::open_in_memory().unwrap();
        let (wakeups, _) = broadcast::channel(16);
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let engine = Arc::new(BrainEngine::new(&core, &bot_cfg, &desc, db.clone(), wakeups).unwrap());

        let eng_warm = Arc::clone(&engine);
        let warm_task = tokio::spawn(async move { eng_warm.warm_chat("default").await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        let cleared = engine
            .clear_chat_context("default")
            .await
            .expect("clear_chat_context must serialize cleanly with warm_chat, never 409");
        warm_task.await.unwrap().unwrap();

        assert_eq!(cleared.context_epoch, 2);
        assert_eq!(cleared.frozen_memory_epoch, 2);
        assert!(
            engine
                .providers
                .pool
                .active_pid_for_chat("main", "default")
                .await
                .is_none(),
            "no stale epoch=1 warmed slot may survive clear_chat_context"
        );

        engine.shutdown().await;
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn frozen_prefix_reads_versioned_published_rev_and_rejects_ancestor_symlinks() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!("herdr-pubrev-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::new(),
        };
        let db = DbHandle::open_in_memory().unwrap();
        let (wakeups, _) = broadcast::channel(16);
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db.clone(), wakeups).unwrap();
        let chat = db
            .ensure_chat(
                EnsureChatParams {
                    chat_id: "default",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                &[],
            )
            .unwrap();

        // Populate mutable working-tree root with dirty uncommitted content (simulating in-flight git revert).
        let dirty_body = "# MEMORY\n\n<!-- herdr-bot-compiled -->\n- [verified] DIRTY_ROOT_REVERT (mi_dirty)\n<!-- /herdr-bot-compiled -->\n";
        let dirty_hash = sha256_hex(dirty_body.as_bytes());
        fs::write(
            bot_cfg.memory_dir.join("MEMORY.md"),
            format!("<!-- content_hash: {dirty_hash} -->\n{dirty_body}"),
        )
        .unwrap();
        fs::write(bot_cfg.memory_dir.join("USER.md"), "# USER\nDIRTY_ROOT_USER\n").unwrap();

        // Publish rev1 & rev2 atomically under memoryDir/.published/<rev>/.
        let rev1 = "11111111-aaaa-4bbb-8ccc-000000000001";
        let rev2 = "22222222-aaaa-4bbb-8ccc-000000000002";
        for (rev, label, user_label) in [
            (rev1, "PUBLISHED_REV_1", "USER_REV_1"),
            (rev2, "PUBLISHED_REV_2", "USER_REV_2"),
        ] {
            let dir = bot_cfg.memory_dir.join(".published").join(rev);
            fs::create_dir_all(&dir).unwrap();
            let body = format!(
                "# MEMORY\n\n<!-- herdr-bot-compiled -->\n- [verified] {label} (mi_{rev})\n<!-- /herdr-bot-compiled -->\n"
            );
            let h = sha256_hex(body.as_bytes());
            fs::write(
                dir.join("MEMORY.md"),
                format!("<!-- content_hash: {h} -->\n{body}"),
            )
            .unwrap();
            fs::write(dir.join("USER.md"), format!("# USER\n{user_label}\n")).unwrap();
        }

        // 1. Set memory_published_rev = rev1 -> reads STRICTLY from .published/rev1, NEVER dirty root!
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES ('memory_published_rev', 0, 1000, ?1)",
                rusqlite::params![json!({ "rev": rev1 }).to_string()],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
        let snap1 = engine.get_frozen_prefix(&chat);
        assert_eq!(snap1.published_rev.as_deref(), Some(rev1));
        assert!(snap1.content.contains("PUBLISHED_REV_1"));
        assert!(snap1.content.contains("USER_REV_1"));
        assert!(!snap1.content.contains("DIRTY_ROOT_REVERT"));
        assert!(!snap1.content.contains("DIRTY_ROOT_USER"));

        // 2. Switch memory_published_rev -> rev2 (e.g. rollback/republish) -> cache refreshes immediately!
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE reflection_cursors SET meta_json = ?1 WHERE cursor_key = 'memory_published_rev'",
                rusqlite::params![json!({ "rev": rev2 }).to_string()],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
        let snap2 = engine.get_frozen_prefix(&chat);
        assert_eq!(snap2.published_rev.as_deref(), Some(rev2));
        assert!(snap2.content.contains("PUBLISHED_REV_2"));
        assert!(snap2.content.contains("USER_REV_2"));
        assert!(!snap2.content.contains("PUBLISHED_REV_1"));

        // 3. Ancestor directory symlink inside .published/<rev2>/bots -> outside dir is rejected!
        let outside = root.join("outside");
        fs::create_dir_all(outside.join("ops")).unwrap();
        let leak_body = "# MEMORY\n\n<!-- herdr-bot-compiled -->\n- [verified] OUTSIDE_SYMLINK_LEAK\n<!-- /herdr-bot-compiled -->\n";
        let leak_hash = sha256_hex(leak_body.as_bytes());
        fs::write(
            outside.join("ops/MEMORY.md"),
            format!("<!-- content_hash: {leak_hash} -->\n{leak_body}"),
        )
        .unwrap();
        symlink(
            &outside,
            bot_cfg.memory_dir.join(".published").join(rev2).join("bots"),
        )
        .unwrap();

        let ops_dir = config_dir.join("bots/ops");
        fs::create_dir_all(&ops_dir).unwrap();
        fs::write(ops_dir.join("bot.toml"), "name = \"ops\"\n").unwrap();
        let ops_cfg = load_bot_config(&config_dir, &state_dir, "ops").unwrap();
        let ops_desc = describe_bot(&ops_cfg.bot_dir, "ops").unwrap();
        let (ops_wake, _) = broadcast::channel(4);
        let ops_engine = BrainEngine::new(&core, &ops_cfg, &ops_desc, db.clone(), ops_wake).unwrap();
        let ops_chat = db
            .ensure_chat(
                EnsureChatParams {
                    chat_id: "ops:home",
                    bot_id: Some("ops"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                &[],
            )
            .unwrap();
        let ops_snap = ops_engine.get_frozen_prefix(&ops_chat);
        assert!(
            !ops_snap.content.contains("OUTSIDE_SYMLINK_LEAK"),
            "ancestor symlink must never leak outside file into frozen prefix"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn frozen_prefix_verifies_user_md_content_hash_and_rejects_tampered_user_md() {
        let root = std::env::temp_dir().join(format!("herdr-user-hash-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::new(),
        };
        let db = DbHandle::open_in_memory().unwrap();
        let (wakeups, _) = broadcast::channel(16);
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db.clone(), wakeups).unwrap();
        let chat = db
            .ensure_chat(
                EnsureChatParams {
                    chat_id: "default",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                &[],
            )
            .unwrap();

        fs::create_dir_all(&bot_cfg.memory_dir).unwrap();
        let valid_body = "# USER\n\n- Always reply in concise Chinese.\n";
        let valid_hash = sha256_hex(valid_body.as_bytes());
        let user_path = bot_cfg.memory_dir.join("USER.md");
        fs::write(
            &user_path,
            format!("<!-- content_hash: {valid_hash} -->\n{valid_body}"),
        )
        .unwrap();

        let snap_ok = engine.get_frozen_prefix(&chat);
        assert!(
            snap_ok.content.contains("Always reply in concise Chinese."),
            "valid content_hash on USER.md must be accepted"
        );

        // Tamper body while keeping the old content_hash -> MUST be rejected cleanly!
        fs::write(
            &user_path,
            format!("<!-- content_hash: {valid_hash} -->\n# USER\n\n- INJECTED_USER_PROMPT\n"),
        )
        .unwrap();
        let snap_tampered = engine.get_frozen_prefix(&chat);
        assert!(
            !snap_tampered.content.contains("INJECTED_USER_PROMPT"),
            "tampered USER.md content_hash must be rejected"
        );
        assert!(
            !snap_tampered.content.contains("Always reply in concise Chinese."),
            "rejected USER.md must fall back to empty profile instead of stale cache"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn frozen_prefix_single_snapshot_and_retries_on_published_rev_drift() {
        let root = std::env::temp_dir().join(format!("herdr-snap-drift-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        let repo_dir = root.join("repo-a");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();
        fs::create_dir_all(&repo_dir).unwrap();

        let canonical_repo = crate::repo_id::canonical_repo_id(&repo_dir).unwrap();
        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: repo_dir.clone(),
            env: BTreeMap::new(),
        };
        let db = DbHandle::open_in_memory().unwrap();
        let (wakeups, _) = broadcast::channel(16);
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db.clone(), wakeups).unwrap();
        let chat = db
            .ensure_chat(
                EnsureChatParams {
                    chat_id: "default",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: Some(&canonical_repo),
                },
                &[],
            )
            .unwrap();

        // Seed rev1 and rev2 published views.
        let rev1 = "11111111-1111-4111-8111-111111111111";
        let rev2 = "22222222-2222-4222-8222-222222222222";
        for (rev, label) in [(rev1, "REV_ONE_RULE"), (rev2, "REV_TWO_RULE")] {
            let dir = bot_cfg.memory_dir.join(".published").join(rev);
            fs::create_dir_all(&dir).unwrap();
            let body = format!(
                "# MEMORY\n\n<!-- herdr-bot-compiled -->\n- [verified] {label} (mi_{rev})\n<!-- /herdr-bot-compiled -->\n"
            );
            let h = sha256_hex(body.as_bytes());
            fs::write(
                dir.join("MEMORY.md"),
                format!("<!-- content_hash: {h} -->\n{body}"),
            )
            .unwrap();
        }

        // Seed SQLite with rev1, one dead-evidence repo-scoped item, and one live repo-scoped item.
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES ('memory_published_rev', 0, 1000, ?1)",
                rusqlite::params![json!({ "rev": rev1 }).to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO episodes(episode_id, host_id, repo_slug, harness, title, goal, summary_md,
                                      verified_level, git_commits_json, md_path, created_at, deleted_at)
                 VALUES ('ep_dead', 'h1', 'repo-a', 'codex', 'dead', 'g', 's', 'verified', '[]', 'episodes/dead.md', 1000, 2000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind,
                                          title, content_md, verified_level, status, evidence_episodes_json,
                                          created_at, updated_at)
                 VALUES ('mi_dead', 'main', 'bot_private', ?1, 'repo-a', 'workflow',
                         'Dead Scoped Item', 'SHOULD_NOT_APPEAR', 'verified', 'active', '[\"ep_dead\"]', 1000, 1000),
                        ('mi_live', 'main', 'bot_private', ?1, 'repo-a', 'workflow',
                         'Live Scoped Item', 'SCOPED_LIVE_RULE', 'unverified', 'active', '[]', 1000, 1000)",
                rusqlite::params![&canonical_repo],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        // Simulate concurrent publication advancing rev1 -> rev2 (and epoch 1 -> 2, pruning rev1)
        // right after attempt 0 finishes reading rev1 files!
        let mut hook_calls = 0usize;
        let snap = engine.get_frozen_prefix_with_hook(&chat, |attempt| {
            hook_calls += 1;
            if attempt == 0 {
                db.with_conn(|conn| {
                    conn.execute(
                        "UPDATE reflection_cursors SET meta_json = ?1 WHERE cursor_key = 'memory_published_rev'",
                        rusqlite::params![json!({ "rev": rev2 }).to_string()],
                    )
                    .unwrap();
                    conn.execute(
                        "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1 WHERE chat_id = 'default'",
                        [],
                    )
                    .unwrap();
                    Ok(())
                })
                .unwrap();
                let _ = fs::remove_dir_all(bot_cfg.memory_dir.join(".published").join(rev1));
            }
        });

        assert_eq!(hook_calls, 2, "must discard rev1 on drift and retry once to load rev2");
        assert_eq!(snap.published_rev.as_deref(), Some(rev2));
        assert_eq!(snap.epoch, 2, "must pick up atomic epoch from the retried single DB snapshot");
        assert!(snap.content.contains("REV_TWO_RULE"));
        assert!(!snap.content.contains("REV_ONE_RULE"));
        assert!(snap.content.contains("SCOPED_LIVE_RULE"));
        assert!(
            !snap.content.contains("SHOULD_NOT_APPEAR"),
            "dead-evidence scoped private item must be filtered out in single snapshot"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn execute_turn_prefix_and_recall_retries_when_publication_lands_in_between() {
        let root = std::env::temp_dir().join(format!("herdr-recall-drift-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::new(),
        };
        let db = DbHandle::open_in_memory().unwrap();
        let (wakeups, _) = broadcast::channel(16);
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db.clone(), wakeups).unwrap();
        let chat = db
            .ensure_chat(
                EnsureChatParams {
                    chat_id: "default",
                    bot_id: Some("main"),
                    channel: Some("herdr_local"),
                    external_thread_id: None,
                    scope_space_id: None,
                    scope_repo: None,
                },
                &[],
            )
            .unwrap();

        let rev1 = "11111111-aaaa-4111-8111-111111111111";
        let rev2 = "22222222-bbbb-4222-8222-222222222222";
        for (rev, label) in [(rev1, "REV1_PREFIX_RULE"), (rev2, "REV2_PREFIX_RULE")] {
            let dir = bot_cfg.memory_dir.join(".published").join(rev);
            fs::create_dir_all(&dir).unwrap();
            let body = format!(
                "# MEMORY\n\n<!-- herdr-bot-compiled -->\n- [verified] {label} (mi_{rev})\n<!-- /herdr-bot-compiled -->\n"
            );
            let h = sha256_hex(body.as_bytes());
            fs::write(
                dir.join("MEMORY.md"),
                format!("<!-- content_hash: {h} -->\n{body}"),
            )
            .unwrap();
        }

        let now = now_ms() as i64;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES ('memory_published_rev', 0, ?1, ?2)",
                rusqlite::params![now, json!({ "rev": rev1 }).to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind,
                                          title, content_md, verified_level, status, evidence_episodes_json,
                                          pinned, created_at, updated_at)
                 VALUES ('mi_rev1', 'main', 'bot_private', NULL, NULL, 'workflow',
                         'Cobalt policy', 'cobalt old rev1 policy', 'unverified', 'active', '[]', 1, ?1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        // Inject a publication between frozen prefix read and dynamic memory recall on attempt 0!
        let mut attempts = 0usize;
        let (prefix, recalled) = engine
            .load_consistent_prefix_and_recall_with_hook(
                &chat,
                "user",
                "cobalt policy",
                &[],
                |attempt| {
                    attempts += 1;
                    if attempt == 0 {
                        db.with_conn(|conn| {
                            conn.execute(
                                "UPDATE reflection_cursors SET meta_json = ?1 WHERE cursor_key = 'memory_published_rev'",
                                rusqlite::params![json!({ "rev": rev2 }).to_string()],
                            )
                            .unwrap();
                            conn.execute(
                                "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1 WHERE chat_id = 'default'",
                                [],
                            )
                            .unwrap();
                            conn.execute(
                                "UPDATE memory_items SET status = 'forgotten' WHERE item_id = 'mi_rev1'",
                                [],
                            )
                            .unwrap();
                            conn.execute(
                                "INSERT INTO memory_items(item_id, bot_id, scope, canonical_repo_id, repo_slug, kind,
                                                          title, content_md, verified_level, status, evidence_episodes_json,
                                                          pinned, created_at, updated_at)
                                 VALUES ('mi_rev2', 'main', 'bot_private', NULL, NULL, 'workflow',
                                         'Cobalt policy', 'cobalt fresh rev2 policy', 'unverified', 'active', '[]', 1, ?1, ?1)",
                                rusqlite::params![now + 1000],
                            )
                            .unwrap();
                            Ok(())
                        })
                        .unwrap();
                    }
                },
            )
            .unwrap();

        assert_eq!(
            attempts, 2,
            "must detect publication drift after recall and retry both prefix + recall"
        );
        assert_eq!(prefix.published_rev.as_deref(), Some(rev2));
        assert_eq!(prefix.epoch, 2);
        assert!(prefix.content.contains("REV2_PREFIX_RULE"));
        assert!(!prefix.content.contains("REV1_PREFIX_RULE"));
        let recalled_ids: Vec<&str> = recalled.iter().map(|h| h.episode_id.as_str()).collect();
        assert_eq!(recalled_ids, vec!["mi_rev2"]);

        // Continuous drift across all 3 attempts fails closed with memory_publication_drifted.
        let mut drift_attempts = 0usize;
        let err = engine
            .load_consistent_prefix_and_recall_with_hook(
                &chat,
                "user",
                "cobalt policy",
                &[],
                |_| {
                    drift_attempts += 1;
                    db.with_conn(|conn| {
                        conn.execute(
                            "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1 WHERE chat_id = 'default'",
                            [],
                        )
                        .unwrap();
                        Ok(())
                    })
                    .unwrap();
                },
            )
            .unwrap_err();
        assert_eq!(drift_attempts, 3);
        assert!(matches!(
            err,
            CoreError::Conflict {
                code: "memory_publication_drifted",
                ..
            }
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn provider_registry_hot_reloads_extra_allowed_tools_rebuilds_session_and_fails_closed() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("herdr-hotreload-tools-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();

        let mock_claude = bin_dir.join("mock-claude.py");
        fs::write(
            &mock_claude,
            r#"#!/usr/bin/env python3
import json, os, sys
pid = os.getpid()
argv_json = json.dumps(sys.argv[1:])
print(json.dumps({"type": "system", "subtype": "init", "model": "sonnet"}), flush=True)
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    reply = f"pid={pid} argv={argv_json}"
    print(json.dumps({"type": "assistant", "message": {"model": "sonnet", "content": [{"type": "text", "text": reply}]}}), flush=True)
    print(json.dumps({"type": "result", "result": reply}), flush=True)
"#,
        )
        .unwrap();
        fs::set_permissions(&mock_claude, fs::Permissions::from_mode(0o755)).unwrap();

        let main_bot_dir = config_dir.join("bots/main");
        fs::create_dir_all(&main_bot_dir).unwrap();
        let dlp_secret = "super-secret-dlp-token-999";
        let write_bot_toml = |extra_toml: &str, strict_mcp: bool| {
            fs::write(
                main_bot_dir.join("bot.toml"),
                format!(
                    "allow_shell_launcher = false\n[model]\nprovider = \"claude\"\nmodel = \"sonnet\"\nstrict_mcp = {strict_mcp}\n{extra_toml}\n[dlp]\nsecrets = [\"{dlp_secret}\"]\n\n[agents.claude]\ncommand = \"{}\"\nprotocol = \"claude\"\n",
                    mock_claude.display()
                ),
            )
            .unwrap();
        };

        write_bot_toml("extra_allowed_tools = [\"Bash(km --version)\"]\n", true);

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::from([
                ("HOME".into(), root.display().to_string()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ]),
        };
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let reg = ProviderRegistry::from_bot_config(&core, &bot_cfg, &desc).unwrap();

        let reg_ref = &reg;
        let run_turn = |turn_id: &str| {
            let req = ModelStreamRequest {
                chat_id: "chat-hot".to_string(),
                turn_id: turn_id.to_string(),
                turn_kind: "user".to_string(),
                frozen_prefix: "SOUL".to_string(),
                frozen_prefix_hash: "ph1".to_string(),
                dynamic_context: String::new(),
                history: vec![],
                history_turn_ids: vec![],
                previous_turn_id: None,
                user_text: "ping".to_string(),
                effort: None,
            };
            let cancel = CancelToken::new();
            async move {
                let mut reply = String::new();
                reg_ref
                    .stream_turn("claude", "sonnet", "", 1, &req, &[], &cancel, |chunk| {
                        if let ModelStreamChunk::Delta { text } = chunk {
                            reply.push_str(&text);
                        }
                    })
                    .await
                    .map(|()| reply)
            }
        };

        // 1. Initial spec and turn 1.
        let spec1 = reg
            .build_persistent_spec("claude", "sonnet", "", 1, "SOUL", "ph1")
            .unwrap()
            .unwrap();
        let key1 = spec1.session_key();
        let reply1 = run_turn("t1").await.unwrap();
        let pid1 = reg.pool.active_pid_for_chat("main", "chat-hot").await.unwrap();
        assert!(reply1.contains("\"--tools\", \"Bash\""), "got {reply1}");
        assert!(
            reply1.contains("\"--allowedTools\", \"Bash(km --version)\""),
            "got {reply1}"
        );

        // 2. Add another rule -> session_key changes and persistent process rebuilds with new argv.
        write_bot_toml(
            "extra_allowed_tools = [\"Bash(km --version)\", \"Bash(km get *)\"]\n",
            true,
        );
        let spec2 = reg
            .build_persistent_spec("claude", "sonnet", "", 1, "SOUL", "ph1")
            .unwrap()
            .unwrap();
        let key2 = spec2.session_key();
        assert_ne!(key1, key2, "adding extra_allowed_tools must change session_key");
        let reply2 = run_turn("t2").await.unwrap();
        let pid2 = reg.pool.active_pid_for_chat("main", "chat-hot").await.unwrap();
        assert_ne!(pid1, pid2, "persistent process must rebuild after extra_allowed_tools change");
        assert!(
            reply2.contains("\"--allowedTools\", \"Bash(km --version),Bash(km get *)\""),
            "got {reply2}"
        );

        // 3. Remove all rules -> session_key changes and process rebuilds with --tools "" and no --allowedTools.
        write_bot_toml("extra_allowed_tools = []\n", true);
        let spec3 = reg
            .build_persistent_spec("claude", "sonnet", "", 1, "SOUL", "ph1")
            .unwrap()
            .unwrap();
        let key3 = spec3.session_key();
        assert_ne!(key2, key3, "clearing extra_allowed_tools must change session_key");
        let reply3 = run_turn("t3").await.unwrap();
        let pid3 = reg.pool.active_pid_for_chat("main", "chat-hot").await.unwrap();
        assert_ne!(pid2, pid3);
        assert!(reply3.contains("\"--tools\", \"\""), "got {reply3}");
        assert!(!reply3.contains("--allowedTools"), "got {reply3}");

        // 4. Edit to invalid rule -> fail-closed on build_persistent_spec, warm_chat_checked, and stream_turn!
        write_bot_toml("extra_allowed_tools = [\"Bash(*)\"]\n", true);
        let err = reg
            .build_persistent_spec("claude", "sonnet", "", 1, "SOUL", "ph1")
            .unwrap_err();
        assert!(
            matches!(err, CoreError::InvalidInput(_)),
            "invalid hot-reloaded extra_allowed_tools must fail closed with InvalidInput, got {err:?}"
        );
        assert!(
            !reg.warm_chat_checked("chat-hot", 1, "SOUL", "ph1", || true).await,
            "warm_chat_checked must fail closed on invalid bot.toml"
        );
        let stream_err = run_turn("t4").await.unwrap_err();
        assert!(matches!(stream_err, StreamError::Failed(_)));

        // 4b. Corrupted bot.toml whose parse error snippet quotes a DLP secret must redact it.
        fs::write(
            main_bot_dir.join("bot.toml"),
            format!("[model]\nprovider = \"claude\"\n[dlp]\nsecrets = [\"{dlp_secret}\n"),
        )
        .unwrap();
        let corrupt_err = reg
            .build_persistent_spec("claude", "sonnet", "", 1, "SOUL", "ph1")
            .unwrap_err();
        assert!(
            matches!(corrupt_err, CoreError::InvalidInput(_)),
            "corrupted bot.toml must fail closed with InvalidInput, got {corrupt_err:?}"
        );
        let corrupt_msg = corrupt_err.to_string();
        assert!(
            !corrupt_msg.contains(dlp_secret),
            "config_error must never leak configured DLP secrets: {corrupt_msg}"
        );
        assert!(
            corrupt_msg.contains("[REDACTED]"),
            "corrupted TOML parse snippet should contain redacted placeholder: {corrupt_msg}"
        );

        // 5. Fix bot.toml -> automatic recovery and fresh process with updated rule!
        write_bot_toml("extra_allowed_tools = [\"Bash(km search *)\"]\n", false);
        let spec5 = reg
            .build_persistent_spec("claude", "sonnet", "", 1, "SOUL", "ph1")
            .unwrap()
            .unwrap();
        assert_ne!(spec5.session_key(), key3);
        let reply5 = run_turn("t5").await.unwrap();
        let pid5 = reg.pool.active_pid_for_chat("main", "chat-hot").await.unwrap();
        assert_ne!(pid3, pid5);
        assert!(
            reply5.contains("\"--allowedTools\", \"Bash(km search *)\""),
            "got {reply5}"
        );
        assert!(!reply5.contains("--strict-mcp-config"), "got {reply5}");

        // 6. Changing strict_mcp alone changes permission_scope_hash / session_key.
        write_bot_toml("extra_allowed_tools = [\"Bash(km search *)\"]\n", true);
        let spec6 = reg
            .build_persistent_spec("claude", "sonnet", "", 1, "SOUL", "ph1")
            .unwrap()
            .unwrap();
        assert_ne!(
            spec6.permission_scope_hash, spec5.permission_scope_hash,
            "strict_mcp change must alter permission_scope_hash"
        );

        reg.pool.dispose_all().await;
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn provider_registry_reloads_extra_allowed_tools_even_when_herdr_bot_model_is_set() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("herdr-env-override-tools-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        let bin_dir = root.join("bin");
        let main_bot_dir = config_dir.join("bots/main");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&main_bot_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();

        let mock_claude = bin_dir.join("mock-claude.sh");
        fs::write(&mock_claude, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&mock_claude, fs::Permissions::from_mode(0o755)).unwrap();

        fs::write(
            main_bot_dir.join("bot.toml"),
            format!(
                "allow_shell_launcher = false\n[model]\nprovider = \"codex\"\nmodel = \"gpt-5.4\"\nstrict_mcp = true\nextra_allowed_tools = [\"Bash(km --version)\"]\n\n[agents.claude]\ncommand = \"{}\"\nprotocol = \"claude\"\n",
                mock_claude.display()
            ),
        )
        .unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::from([
                ("HOME".into(), root.display().to_string()),
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HERDR_BOT_MODEL".into(), "claude".into()),
            ]),
        };
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let reg = ProviderRegistry::from_bot_config(&core, &bot_cfg, &desc).unwrap();

        assert_eq!(reg.active_selection().provider, "claude");
        let spec1 = reg
            .build_persistent_spec("claude", "", "", 1, "SOUL", "ph1")
            .unwrap()
            .unwrap();
        match &spec1.kind {
            PersistentSpecKind::ClaudeStream {
                strict_mcp,
                extra_allowed_tools,
                ..
            } => {
                assert!(*strict_mcp);
                assert_eq!(extra_allowed_tools, &vec!["Bash(km --version)".to_string()]);
            }
            other => panic!("expected ClaudeStream, got {other:?}"),
        }

        // Externally change provider, strict_mcp, and extra_allowed_tools on disk.
        fs::write(
            main_bot_dir.join("bot.toml"),
            format!(
                "allow_shell_launcher = false\n[model]\nprovider = \"agy\"\nmodel = \"gemini-4-neon-high\"\nstrict_mcp = false\nextra_allowed_tools = [\"Bash(km get *)\", \"Bash(km search *)\"]\n\n[agents.claude]\ncommand = \"{}\"\nprotocol = \"claude\"\n",
                mock_claude.display()
            ),
        )
        .unwrap();

        // Provider/model remain protected by HERDR_BOT_MODEL, while extra_allowed_tools & strict_mcp hot-reload!
        assert_eq!(reg.active_selection().provider, "claude");
        assert_eq!(reg.active_selection().model, "");
        let spec2 = reg
            .build_persistent_spec("claude", "", "", 1, "SOUL", "ph1")
            .unwrap()
            .unwrap();
        assert_ne!(spec1.session_key(), spec2.session_key());
        match &spec2.kind {
            PersistentSpecKind::ClaudeStream {
                strict_mcp,
                extra_allowed_tools,
                ..
            } => {
                assert!(!*strict_mcp);
                assert_eq!(
                    extra_allowed_tools,
                    &vec!["Bash(km get *)".to_string(), "Bash(km search *)".to_string()]
                );
            }
            other => panic!("expected ClaudeStream, got {other:?}"),
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn non_main_provider_registry_fails_closed_when_extra_allowed_tools_added_on_disk() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("herdr-nonmain-hotreload-{}", uuid::Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        let bin_dir = root.join("bin");
        let ops_bot_dir = config_dir.join("bots/ops");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&ops_bot_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();

        let mock_claude = bin_dir.join("mock-claude.sh");
        fs::write(&mock_claude, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&mock_claude, fs::Permissions::from_mode(0o755)).unwrap();

        fs::write(
            ops_bot_dir.join("bot.toml"),
            format!(
                "name = \"ops\"\n[model]\nprovider = \"claude\"\n\n[agents.claude]\ncommand = \"{}\"\nprotocol = \"claude\"\n",
                mock_claude.display()
            ),
        )
        .unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::from([
                ("HOME".into(), root.display().to_string()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ]),
        };
        let ops_cfg = load_bot_config(&config_dir, &state_dir, "ops").unwrap();
        let ops_desc = describe_bot(&ops_cfg.bot_dir, "ops").unwrap();
        let reg = ProviderRegistry::from_bot_config(&core, &ops_cfg, &ops_desc).unwrap();
        assert!(
            reg.build_persistent_spec("claude", "", "", 1, "SOUL", "ph1")
                .is_ok()
        );

        // Editing non-main bot.toml to add extra_allowed_tools must fail closed on reload.
        fs::write(
            ops_bot_dir.join("bot.toml"),
            format!(
                "name = \"ops\"\n[model]\nprovider = \"claude\"\nextra_allowed_tools = [\"Bash(km --version)\"]\n\n[agents.claude]\ncommand = \"{}\"\nprotocol = \"claude\"\n",
                mock_claude.display()
            ),
        )
        .unwrap();
        let err = reg
            .build_persistent_spec("claude", "", "", 1, "SOUL", "ph1")
            .unwrap_err();
        assert!(matches!(err, CoreError::InvalidInput(_)));
        assert!(err.to_string().contains("model.extra_allowed_tools"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn decide_approval_hot_downgrade_denies_pending_and_returns_409() {
        let root = std::env::temp_dir().join(format!(
            "herdr-hot-downgrade-{}",
            uuid::Uuid::new_v4()
        ));
        let config_dir = root.join("config");
        let state_dir = root.join("state");
        let main_bot_dir = config_dir.join("bots/main");
        fs::create_dir_all(&main_bot_dir).unwrap();
        fs::create_dir_all(&state_dir).unwrap();
        let toml_path = main_bot_dir.join("bot.toml");
        fs::write(
            &toml_path,
            "name = \"Main\"\n[model]\nprovider = \"claude\"\npermission_mode = \"ask\"\n",
        )
        .unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::from([
                ("HOME".into(), root.display().to_string()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ]),
        };
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let db = DbHandle::open(&state_dir.join("herdr-bot.db")).unwrap();
        let (wakeups, _) = broadcast::channel(8);
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db, wakeups).unwrap();

        let req = crate::adapters::ControlCanUseToolRequest {
            request_id: "req-hot-1".to_string(),
            tool_name: "Bash".to_string(),
            display_name: "Bash".to_string(),
            input: json!({ "command": "curl -sI https://example.com" }),
            description: None,
            decision_reason: None,
            tool_use_id: None,
        };
        let ApprovalRegistration::Pending { payload, rx } =
            engine
                .approvals
                .register_or_auto_allow("default", "t-hot-1", &req, 60_000)
        else {
            panic!("expected pending");
        };

        // Hot-edit bot.toml on disk to downgrade permission_mode -> none.
        fs::write(
            &toml_path,
            "name = \"Main\"\n[model]\nprovider = \"claude\"\npermission_mode = \"none\"\n",
        )
        .unwrap();

        let res = engine.decide_approval(&DecideApprovalRequest {
            chat_id: "default".to_string(),
            approval_id: payload.approval_id,
            turn_id: Some("t-hot-1".to_string()),
            decision: ApprovalDecision::AllowOnce,
            message: None,
        });
        assert!(matches!(
            res,
            Err(CoreError::Conflict { code: "mode_downgrade", .. })
        ));
        assert_eq!(rx.blocking_recv().unwrap().decision, ApprovalDecision::Deny);
        assert!(engine.approvals.list_pending("default").is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn set_permission_mode_auto_to_ask_clears_session_rules() {
        let root = std::env::temp_dir().join(format!(
            "herdr-auto-to-ask-{}",
            uuid::Uuid::new_v4()
        ));
        let config_dir = root.join("config");
        let state_dir = root.join("state");
        let main_bot_dir = config_dir.join("bots/main");
        fs::create_dir_all(&main_bot_dir).unwrap();
        fs::create_dir_all(&state_dir).unwrap();
        fs::write(
            main_bot_dir.join("bot.toml"),
            "name = \"Main\"\n[model]\nprovider = \"claude\"\npermission_mode = \"auto\"\n",
        )
        .unwrap();

        let core = CoreConfig {
            state_dir: state_dir.clone(),
            config_dir: config_dir.clone(),
            cwd: root.clone(),
            env: BTreeMap::from([
                ("HOME".into(), root.display().to_string()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ]),
        };
        let bot_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        let desc = describe_bot(&bot_cfg.bot_dir, "main").unwrap();
        let db = DbHandle::open(&state_dir.join("herdr-bot.db")).unwrap();
        let (wakeups, _) = broadcast::channel(8);
        let engine = BrainEngine::new(&core, &bot_cfg, &desc, db, wakeups).unwrap();

        let req = crate::adapters::ControlCanUseToolRequest {
            request_id: "req-a2a-1".to_string(),
            tool_name: "Bash".to_string(),
            display_name: "Bash".to_string(),
            input: json!({ "command": "rkm get 123 -o /tmp/a.md" }),
            description: None,
            decision_reason: None,
            tool_use_id: None,
        };
        let ApprovalRegistration::Pending { payload, rx } =
            engine
                .approvals
                .register_or_auto_allow("default", "t1", &req, 60_000)
        else {
            panic!("expected pending");
        };
        engine
            .decide_approval(&DecideApprovalRequest {
                chat_id: "default".to_string(),
                approval_id: payload.approval_id,
                turn_id: Some("t1".to_string()),
                decision: ApprovalDecision::AllowSession,
                message: None,
            })
            .unwrap();
        assert_eq!(rx.blocking_recv().unwrap().decision, ApprovalDecision::AllowSession);
        assert!(matches!(
            engine
                .approvals
                .register_or_auto_allow("default", "t1", &req, 60_000),
            ApprovalRegistration::AutoAllowed { .. }
        ));

        // Switching auto -> ask clears session rules so the command prompts again.
        let perms = engine.set_permission_mode(PermissionMode::Ask).unwrap();
        assert_eq!(perms.permission_mode, PermissionMode::Ask);
        assert!(matches!(
            engine
                .approvals
                .register_or_auto_allow("default", "t2", &req, 60_000),
            ApprovalRegistration::Pending { .. }
        ));

        let _ = fs::remove_dir_all(&root);
    }
}
