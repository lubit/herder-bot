use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use herdr_bot_protocol::{ModelSelection, ModelSelectionPatch, PermissionMode};
use serde::{Deserialize, Serialize};
use toml_edit::{DocumentMut, Item, Table, value};
use uuid::Uuid;

use crate::effort::{is_valid_effort, is_valid_provider, normalize_provider_id};
use crate::redact::{extract_proxy_secrets, redact_text};
use crate::{CoreError, CoreResult};

pub const DEFAULT_TIMEOUT_MS: u64 = 180_000;
pub const MAX_TIMEOUT_MS: u64 = 2_147_483_647;
pub const DEFAULT_SESSION_IDLE_MS: u64 = 1_800_000;
pub const DEFAULT_APPROVAL_TIMEOUT_MS: u64 = 300_000;
pub const MIN_APPROVAL_TIMEOUT_MS: u64 = 5_000;
pub const MAX_APPROVAL_TIMEOUT_MS: u64 = 3_600_000;
pub const MAX_EXTRA_ALLOWED_TOOLS_COUNT: usize = 32;
pub const MAX_EXTRA_ALLOWED_TOOL_BYTES: usize = 512;
pub const MAX_EXTRA_ALLOWED_TOOLS_TOTAL_BYTES: usize = 8192;

const ALLOWED_CLI_CREDENTIAL_KEYS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
];

pub fn is_valid_bot_id(bot_id: &str) -> bool {
    let mut chars = bot_id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if bot_id.chars().count() > 128 {
        return false;
    }
    let first_ok = first.is_alphanumeric() || first == '_' || first == '-';
    first_ok && chars.all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

#[allow(dead_code)]
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SpacePolicy {
    #[serde(default = "default_memory_on")]
    pub memory: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub repo: Option<String>,
}

fn default_memory_on() -> String {
    "on".to_string()
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct BotAgentLaunchConfig {
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub argv: Option<Vec<String>>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default, alias = "argvPrefix")]
    pub argv_prefix: Option<Vec<String>>,
    #[serde(default)]
    pub run: Option<Vec<String>>,
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub models: Option<Vec<String>>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ModelConfig {
    #[serde(default = "default_auto")]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default)]
    pub by_agent: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub strict_mcp: bool,
    #[serde(default)]
    pub extra_allowed_tools: Vec<String>,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    #[serde(default = "default_approval_timeout_ms")]
    pub approval_timeout_ms: u64,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_session_idle_ms")]
    pub session_idle_ms: u64,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

impl Default for ModelConfig {
    fn default() -> Self {
        Self {
            provider: default_auto(),
            model: String::new(),
            effort: String::new(),
            by_agent: BTreeMap::new(),
            strict_mcp: true,
            extra_allowed_tools: Vec::new(),
            permission_mode: PermissionMode::None,
            approval_timeout_ms: DEFAULT_APPROVAL_TIMEOUT_MS,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            session_idle_ms: DEFAULT_SESSION_IDLE_MS,
            env: BTreeMap::new(),
        }
    }
}

fn default_auto() -> String {
    "auto".to_string()
}

fn default_true() -> bool {
    true
}

fn default_approval_timeout_ms() -> u64 {
    DEFAULT_APPROVAL_TIMEOUT_MS
}

fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}

fn default_session_idle_ms() -> u64 {
    DEFAULT_SESSION_IDLE_MS
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct GatewayConfig {
    #[serde(default = "default_anthropic")]
    pub format: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub api_key_env: String,
    #[serde(default)]
    pub auth_header: Option<String>,
    #[serde(default)]
    pub proxy: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default = "default_max_tool_steps")]
    pub max_tool_steps: usize,
    #[serde(default = "default_auto")]
    pub effort_mode: String,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            format: default_anthropic(),
            base_url: String::new(),
            api_key: String::new(),
            api_key_env: String::new(),
            auth_header: None,
            proxy: String::new(),
            model: String::new(),
            models: Vec::new(),
            max_tool_steps: 8,
            effort_mode: default_auto(),
        }
    }
}

fn default_anthropic() -> String {
    "anthropic".to_string()
}

fn default_max_tool_steps() -> usize {
    8
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct ResolvedGatewayConfig {
    pub format: String,
    pub base_url: String,
    pub api_key: String,
    pub auth_header: Option<String>,
    pub proxy: Option<String>,
    pub model: String,
    pub models: Vec<String>,
    pub max_tool_steps: usize,
    pub effort_mode: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct DlpConfig {
    #[serde(default)]
    pub secrets: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkerIsolation {
    Host,
    Sandbox,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct WorkerConfig {
    #[serde(default)]
    pub isolation: Option<WorkerIsolation>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Default, Deserialize)]
pub struct BotSettings {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub home: Option<String>,
    #[serde(default)]
    pub allowed_repos: Option<Vec<String>>,
    #[serde(default)]
    pub allowed_tools: Option<Vec<String>>,
    #[serde(default)]
    pub can_delegate_to: Vec<String>,
    #[serde(default)]
    pub agents: BTreeMap<String, BotAgentLaunchConfig>,
    #[serde(default)]
    pub allow_shell_launcher: Option<bool>,
    #[serde(default)]
    pub worker: WorkerConfig,
    #[serde(default)]
    pub model: ModelConfig,
    #[serde(default)]
    pub gateway: GatewayConfig,
    #[serde(default)]
    pub spaces: BTreeMap<String, SpacePolicy>,
    #[serde(default)]
    pub dlp: DlpConfig,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct BotConfig {
    pub bot_id: String,
    pub config_dir: PathBuf,
    pub bot_dir: PathBuf,
    pub home: PathBuf,
    pub memory_dir: PathBuf,
    pub state_dir: PathBuf,
    pub db_path: PathBuf,
    pub bot: BotSettings,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct BotDescriptor {
    pub bot_id: String,
    pub bot_dir: PathBuf,
    pub name: String,
    pub description: String,
    pub home: PathBuf,
    pub allowed_repos: Option<Vec<PathBuf>>,
    pub allowed_tools: Option<Vec<String>>,
    pub can_delegate_to: Vec<String>,
    pub model: ModelConfig,
    pub gateway: GatewayConfig,
}

fn normalize_lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(path)
    };
    let mut stack: Vec<std::ffi::OsString> = Vec::new();
    let mut has_root = false;
    for comp in abs.components() {
        match comp {
            Component::RootDir => {
                has_root = true;
                stack.clear();
            }
            Component::CurDir => {}
            Component::ParentDir => {
                stack.pop();
            }
            Component::Normal(p) => stack.push(p.to_os_string()),
            Component::Prefix(p) => stack.push(p.as_os_str().to_os_string()),
        }
    }
    let mut out = PathBuf::new();
    if has_root {
        out.push("/");
    }
    for part in stack {
        out.push(part);
    }
    out
}

/// Verifies `path` is lexically and physically contained inside `root`, rejecting any
/// symlink at `root`, any intermediate ancestor directory under `root`, or the leaf target.
/// Mirrors TS `assertContainedPath()` in `src/core/config.ts`.
pub fn assert_contained_path(root: &Path, path: &Path) -> CoreResult<()> {
    let norm_root = normalize_lexical(root);
    let norm_path = normalize_lexical(path);
    let rel = norm_path.strip_prefix(&norm_root).map_err(|_| {
        CoreError::InvalidInput(format!(
            "Path escapes configuration root: {}",
            path.display()
        ))
    })?;

    let root_meta = match fs::symlink_metadata(&norm_root) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(CoreError::Internal(format!(
                "Stat {}: {e}",
                norm_root.display()
            )));
        }
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "Unsafe configuration root: {}",
            norm_root.display()
        )));
    }
    let canonical_root = fs::canonicalize(&norm_root).map_err(|e| {
        CoreError::Internal(format!("Canonicalize {}: {e}", norm_root.display()))
    })?;

    let components: Vec<std::ffi::OsString> = rel
        .components()
        .map(|c| c.as_os_str().to_os_string())
        .collect();
    let mut current = norm_root.clone();
    for (idx, part) in components.iter().enumerate() {
        current.push(part);
        let is_last = idx + 1 == components.len();
        let meta = match fs::symlink_metadata(&current) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                return Err(CoreError::Internal(format!(
                    "Stat {}: {e}",
                    current.display()
                )));
            }
        };
        if meta.file_type().is_symlink() || (!is_last && !meta.file_type().is_dir()) {
            return Err(CoreError::InvalidInput(format!(
                "Unsafe path under configuration root: {}",
                current.display()
            )));
        }
        let canonical_curr = fs::canonicalize(&current).map_err(|e| {
            CoreError::Internal(format!("Canonicalize {}: {e}", current.display()))
        })?;
        if !canonical_curr.starts_with(&canonical_root) {
            return Err(CoreError::InvalidInput(format!(
                "Path escapes configuration root: {}",
                current.display()
            )));
        }
    }
    Ok(())
}

/// Safely reads raw bytes of a regular file strictly contained within `root`, rejecting any
/// ancestor directory symlink or root escape both before and after opening with `O_NOFOLLOW`.
pub fn read_bot_file_bytes_under(root: &Path, path: &Path) -> CoreResult<Option<Vec<u8>>> {
    assert_contained_path(root, path)?;
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CoreError::Internal(format!("Read {}: {e}", path.display()))),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Expected a regular Bot file: {}",
            path.display()
        )));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|e| CoreError::Internal(format!("Open {}: {e}", path.display())))?;
    let actual = file
        .metadata()
        .map_err(|e| CoreError::Internal(format!("Stat {}: {e}", path.display())))?;
    if !actual.is_file() || actual.dev() != meta.dev() || actual.ino() != meta.ino() {
        return Err(CoreError::Internal(format!(
            "Bot file changed while opening: {}",
            path.display()
        )));
    }
    assert_contained_path(root, path)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|e| CoreError::Internal(format!("Read {}: {e}", path.display())))?;
    Ok(Some(bytes))
}

/// Safely reads a UTF-8 regular file strictly contained within `root`, rejecting any ancestor
/// directory symlink or root escape both before and after opening with `O_NOFOLLOW`.
pub fn read_bot_file_under(root: &Path, path: &Path) -> CoreResult<Option<String>> {
    let Some(bytes) = read_bot_file_bytes_under(root, path)? else {
        return Ok(None);
    };
    let text = String::from_utf8(bytes)
        .map_err(|e| CoreError::Internal(format!("Read {}: invalid UTF-8: {e}", path.display())))?;
    Ok(Some(text))
}

pub fn read_bot_file(path: &Path) -> CoreResult<Option<String>> {
    let root = path.parent().unwrap_or_else(|| Path::new("/"));
    read_bot_file_under(root, path)
}

fn is_valid_tool_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'*' | b':' | b'-'))
}

pub fn normalize_extra_allowed_tools(raw: &[String]) -> CoreResult<Vec<String>> {
    if raw.len() > MAX_EXTRA_ALLOWED_TOOLS_COUNT {
        return Err(CoreError::InvalidInput(format!(
            "Invalid model.extra_allowed_tools: at most {MAX_EXTRA_ALLOWED_TOOLS_COUNT} entries are allowed (got {})",
            raw.len()
        )));
    }

    let mut out = Vec::with_capacity(raw.len());
    let mut seen = HashSet::with_capacity(raw.len());

    for entry in raw {
        let trimmed = entry.trim_matches(' ');
        if trimmed.is_empty() {
            return Err(CoreError::InvalidInput(
                "Invalid model.extra_allowed_tools entry: must not be empty".to_string(),
            ));
        }
        if trimmed.len() > MAX_EXTRA_ALLOWED_TOOL_BYTES {
            return Err(CoreError::InvalidInput(format!(
                "Invalid model.extra_allowed_tools entry: exceeds {MAX_EXTRA_ALLOWED_TOOL_BYTES} bytes"
            )));
        }
        if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f || b == b',') {
            return Err(CoreError::InvalidInput(format!(
                "Invalid model.extra_allowed_tools entry: commas and ASCII control characters are not allowed ({trimmed:?})"
            )));
        }

        if let Some(open_idx) = trimmed.find('(') {
            let name = &trimmed[..open_idx];
            if !is_valid_tool_name(name) || !trimmed.ends_with(')') {
                return Err(CoreError::InvalidInput(format!(
                    "Invalid model.extra_allowed_tools entry syntax: {trimmed}"
                )));
            }
            let spec = &trimmed[open_idx + 1..trimmed.len() - 1];
            if spec.trim_matches(' ').is_empty() {
                return Err(CoreError::InvalidInput(format!(
                    "Invalid model.extra_allowed_tools entry: empty specifier in {trimmed}"
                )));
            }
            let mut depth: i32 = 0;
            for b in spec.bytes() {
                match b {
                    b'(' => depth += 1,
                    b')' => {
                        depth -= 1;
                        if depth < 0 {
                            return Err(CoreError::InvalidInput(format!(
                                "Invalid model.extra_allowed_tools entry: unbalanced parentheses in {trimmed}"
                            )));
                        }
                    }
                    _ => {}
                }
            }
            if depth != 0 {
                return Err(CoreError::InvalidInput(format!(
                    "Invalid model.extra_allowed_tools entry: unbalanced parentheses in {trimmed}"
                )));
            }

            if name == "Bash" {
                if spec.chars().all(|c| matches!(c, '*' | ':' | ' ')) {
                    return Err(CoreError::InvalidInput(format!(
                        "Invalid model.extra_allowed_tools entry: overly broad Bash wildcard is not allowed ({trimmed})"
                    )));
                }
                if spec.contains(';')
                    || spec.contains("&&")
                    || spec.contains("||")
                    || spec.contains('|')
                    || spec.contains('`')
                    || spec.contains("$(")
                    || spec.contains('>')
                    || spec.contains('<')
                {
                    return Err(CoreError::InvalidInput(format!(
                        "Invalid model.extra_allowed_tools entry: shell chaining or redirection operators are not allowed ({trimmed})"
                    )));
                }
            }
        } else {
            if !is_valid_tool_name(trimmed) {
                return Err(CoreError::InvalidInput(format!(
                    "Invalid model.extra_allowed_tools entry syntax: {trimmed}"
                )));
            }
            if trimmed == "Bash" {
                return Err(CoreError::InvalidInput(
                    "Invalid model.extra_allowed_tools entry: bare Bash is not allowed; scope it like Bash(km get *)"
                        .to_string(),
                ));
            }
        }

        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }

    let total_bytes: usize =
        out.iter().map(String::len).sum::<usize>() + out.len().saturating_sub(1);
    if total_bytes > MAX_EXTRA_ALLOWED_TOOLS_TOTAL_BYTES {
        return Err(CoreError::InvalidInput(format!(
            "Invalid model.extra_allowed_tools: comma-joined list exceeds {MAX_EXTRA_ALLOWED_TOOLS_TOTAL_BYTES} bytes (got {total_bytes})"
        )));
    }

    Ok(out)
}

pub fn validate_bot_extra_allowed_tools(
    bot_id: &str,
    extra_allowed_tools: &[String],
) -> CoreResult<()> {
    if bot_id != "main" && !extra_allowed_tools.is_empty() {
        return Err(CoreError::InvalidInput(format!(
            "model.extra_allowed_tools is only supported for the main bot (bot_id={bot_id})"
        )));
    }
    Ok(())
}

pub fn validate_bot_permission_mode(bot_id: &str, mode: PermissionMode) -> CoreResult<()> {
    if bot_id != "main" && mode != PermissionMode::None {
        return Err(CoreError::InvalidInput(format!(
            "model.permission_mode = \"{}\" is only supported for the main bot (bot_id={bot_id})",
            mode.as_str()
        )));
    }
    Ok(())
}

pub fn validate_approval_timeout_ms(timeout_ms: u64) -> CoreResult<u64> {
    if !(MIN_APPROVAL_TIMEOUT_MS..=MAX_APPROVAL_TIMEOUT_MS).contains(&timeout_ms) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid model.approval_timeout_ms: expected {MIN_APPROVAL_TIMEOUT_MS}..={MAX_APPROVAL_TIMEOUT_MS} (got {timeout_ms})"
        )));
    }
    Ok(timeout_ms)
}

pub fn effective_permission_mode(
    bot_id: &str,
    turn_kind: &str,
    provider: &str,
    configured: PermissionMode,
) -> PermissionMode {
    if bot_id == "main"
        && turn_kind == "user"
        && matches!(provider, "claude" | "claude-carbon")
    {
        configured
    } else {
        PermissionMode::None
    }
}

pub fn read_bot_settings(bot_dir: &Path) -> CoreResult<BotSettings> {
    let raw = read_bot_file(&bot_dir.join("bot.toml"))?.unwrap_or_default();
    let mut settings: BotSettings = toml::from_str(&raw)
        .map_err(|e| CoreError::InvalidInput(format!("Invalid bot.toml: {e}")))?;

    if settings.worker.isolation.is_none() {
        settings.worker.isolation = Some(if bot_dir.file_name().is_some_and(|name| name == "main") {
            WorkerIsolation::Host
        } else {
            WorkerIsolation::Sandbox
        });
    }
    settings.model.provider = normalize_provider_id(&settings.model.provider);
    if !is_valid_provider(&settings.model.provider) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid model.provider: {}",
            settings.model.provider
        )));
    }
    if !is_valid_effort(&settings.model.effort) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid model.effort: {}",
            settings.model.effort
        )));
    }
    settings.model.extra_allowed_tools =
        normalize_extra_allowed_tools(&settings.model.extra_allowed_tools)?;
    settings.model.approval_timeout_ms =
        validate_approval_timeout_ms(settings.model.approval_timeout_ms)?;
    if settings.model.timeout_ms > 0 {
        settings.model.timeout_ms = settings.model.timeout_ms.min(MAX_TIMEOUT_MS);
    }
    settings.model.session_idle_ms = settings.model.session_idle_ms.clamp(1_000, 3_600_000);
    settings.model.env.retain(|k, v| {
        ALLOWED_CLI_CREDENTIAL_KEYS.contains(&k.as_str()) && v.len() <= 4096
    });
    Ok(settings)
}

pub fn ensure_private_directory(dir: &Path) -> CoreResult<()> {
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .map_err(|e| CoreError::Internal(format!("Create {}: {e}", dir.display())))?;
    let info = fs::symlink_metadata(dir)
        .map_err(|e| CoreError::Internal(format!("Stat {}: {e}", dir.display())))?;
    // SAFETY: getuid takes no arguments and returns current UID.
    let uid = unsafe { libc::getuid() };
    if !info.is_dir() || info.uid() != uid {
        return Err(CoreError::Forbidden(format!(
            "Expected an owned state directory: {}",
            dir.display()
        )));
    }
    if info.mode() & 0o777 != 0o700 {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| CoreError::Internal(format!("Chmod {}: {e}", dir.display())))?;
    }
    Ok(())
}

fn seed_file(path: &Path, contents: &str) -> CoreResult<()> {
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
    {
        Ok(mut f) => f
            .write_all(contents.as_bytes())
            .map_err(|e| CoreError::Internal(format!("Write {}: {e}", path.display()))),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(CoreError::Internal(format!("Seed {}: {e}", path.display()))),
    }
}

fn get_bots_root(config_dir: &Path) -> Option<PathBuf> {
    let root = fs::canonicalize(config_dir).ok()?;
    let bots = config_dir.join("bots");
    if !fs::symlink_metadata(&bots).ok()?.is_dir() {
        return None;
    }
    let real_bots = fs::canonicalize(&bots).ok()?;
    (real_bots == root.join("bots")).then_some(bots)
}

fn checked_bot_dir(bots_root: &Path, bot_id: &str) -> Option<PathBuf> {
    let candidate = bots_root.join(bot_id);
    if !fs::symlink_metadata(&candidate).ok()?.is_dir() {
        return None;
    }
    let real_root = fs::canonicalize(bots_root).ok()?;
    let real_candidate = fs::canonicalize(&candidate).ok()?;
    (real_candidate == real_root.join(bot_id)).then_some(candidate)
}

pub fn find_bot_directory(config_dir: &Path, bot_id: &str) -> Option<PathBuf> {
    if !is_valid_bot_id(bot_id) {
        return None;
    }
    let root = get_bots_root(config_dir)?;
    checked_bot_dir(&root, bot_id)
}

pub fn load_bot_config(
    config_dir: &Path,
    state_dir: &Path,
    bot_id: &str,
) -> CoreResult<BotConfig> {
    if !is_valid_bot_id(bot_id) {
        return Err(CoreError::InvalidInput(format!("Invalid bot_id: {bot_id}")));
    }
    ensure_private_directory(state_dir)?;
    let memory_dir = config_dir.join("memory");
    if bot_id == "main" {
        for dir in [
            config_dir.to_path_buf(),
            config_dir.join("bots"),
            config_dir.join("bots").join("main"),
            memory_dir.clone(),
        ] {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&dir)
                .map_err(|e| CoreError::Internal(format!("Create {}: {e}", dir.display())))?;
            if !fs::symlink_metadata(&dir)
                .map_err(|e| CoreError::Internal(e.to_string()))?
                .is_dir()
            {
                return Err(CoreError::Internal(format!(
                    "Expected a Bot directory: {}",
                    dir.display()
                )));
            }
        }
    }

    let bot_dir = find_bot_directory(config_dir, bot_id)
        .ok_or_else(|| CoreError::NotFound("bot_not_found".to_string()))?;
    assert_contained_path(config_dir, &bot_dir)?;
    assert_contained_path(config_dir, &memory_dir)?;

    if bot_id == "main" {
        seed_file(
            &bot_dir.join("bot.toml"),
            "[model]\nprovider = \"auto\"\nmodel = \"\"\nstrict_mcp = true\ntimeout_ms = 180000\n\n[spaces]\n\n[dlp]\nsecrets = []\n",
        )?;
        seed_file(
            &bot_dir.join("SOUL.md"),
            "# Herdr Bot\n\nPrefer verified evidence and respect the memory policy of each Space.\n",
        )?;
        seed_file(
            &bot_dir.join("MEMORY.md"),
            "# Memory index\n\nThe frozen index is refreshed between sessions.\n",
        )?;
        seed_file(&memory_dir.join("USER.md"), "# User preferences\n")?;
    }

    let bot = read_bot_settings(&bot_dir)?;
    validate_bot_extra_allowed_tools(bot_id, &bot.model.extra_allowed_tools)?;
    validate_bot_permission_mode(bot_id, bot.model.permission_mode)?;
    let home = match bot.home.as_deref() {
        Some(rel) => bot_dir.join(rel),
        None => bot_dir.clone(),
    };

    Ok(BotConfig {
        bot_id: bot_id.to_string(),
        config_dir: config_dir.to_path_buf(),
        bot_dir,
        home,
        memory_dir,
        state_dir: state_dir.to_path_buf(),
        db_path: state_dir.join("botd.sqlite"),
        bot,
    })
}

pub fn describe_bot(bot_dir: &Path, bot_id: &str) -> CoreResult<BotDescriptor> {
    let settings = read_bot_settings(bot_dir)?;
    validate_bot_extra_allowed_tools(bot_id, &settings.model.extra_allowed_tools)?;
    validate_bot_permission_mode(bot_id, settings.model.permission_mode)?;
    let soul = read_bot_file(&bot_dir.join("SOUL.md"))?
        .unwrap_or_default()
        .trim()
        .to_string();
    let mut blocks = soul.split("\n\n");
    let first = blocks.next().unwrap_or("");
    let second = blocks.next().unwrap_or("");
    let heading = first
        .lines()
        .next()
        .and_then(|line| {
            let trimmed = line.trim_start_matches('#');
            let hashes = line.len() - trimmed.len();
            ((1..=6).contains(&hashes) && trimmed.starts_with([' ', '\t']))
                .then(|| trimmed.trim())
        })
        .filter(|h| !h.is_empty());

    let mut secrets = settings.dlp.secrets.clone();
    if !settings.gateway.api_key.is_empty() {
        secrets.push(settings.gateway.api_key.clone());
    }
    let clean = |s: &str| {
        redact_text(s, &secrets)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };

    let heading_name = heading.filter(|h| !h.eq_ignore_ascii_case("soul"));
    let name = settings
        .name
        .as_deref()
        .or(heading_name)
        .unwrap_or(if bot_id == "main" { "Herdr Bot" } else { bot_id });
    let desc_raw = settings.description.as_deref().unwrap_or_else(|| {
        if heading.is_some() {
            let rest = first
                .split_once('\n')
                .map(|(_, r)| r.trim())
                .unwrap_or("");
            if !rest.is_empty() { rest } else { second }
        } else {
            first
        }
    });

    let home = match settings.home.as_deref() {
        Some(h) => bot_dir.join(h),
        None => bot_dir.to_path_buf(),
    };
    let allowed_repos = match settings.allowed_repos {
        Some(ref list) => Some(list.iter().map(|p| bot_dir.join(p)).collect()),
        None if bot_id == "main" => None,
        None => Some(Vec::new()),
    };
    let allowed_tools = match settings.allowed_tools {
        Some(ref list) => Some(list.clone()),
        None if bot_id == "main" => None,
        None => Some(Vec::new()),
    };

    Ok(BotDescriptor {
        bot_id: bot_id.to_string(),
        bot_dir: bot_dir.to_path_buf(),
        name: clean(name),
        description: clean(desc_raw),
        home,
        allowed_repos,
        allowed_tools,
        can_delegate_to: settings.can_delegate_to,
        model: settings.model,
        gateway: settings.gateway,
    })
}

pub fn list_bots(config_dir: &Path) -> Vec<BotDescriptor> {
    let Some(root) = get_bots_root(config_dir) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = fs::read_dir(&root)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            if name != "main" && is_valid_bot_id(&name) && e.file_type().ok()?.is_dir() {
                Some(name)
            } else {
                None
            }
        })
        .collect();
    ids.sort();
    let mut out = Vec::new();
    for id in std::iter::once("main".to_string()).chain(ids) {
        if let Some(dir) = checked_bot_dir(&root, &id)
            && let Ok(desc) = describe_bot(&dir, &id)
        {
            out.push(desc);
        }
    }
    out
}

pub fn resolve_model_config(
    mut cfg: ModelConfig,
    env: &BTreeMap<String, String>,
    bot_id: &str,
) -> CoreResult<ModelConfig> {
    if bot_id == "main"
        && let Some(raw) = env.get("HERDR_BOT_MODEL").map(|s| s.trim()).filter(|s| !s.is_empty())
    {
        let prov = normalize_provider_id(raw);
        if !is_valid_provider(&prov) {
            return Err(CoreError::InvalidInput(format!(
                "Invalid HERDR_BOT_MODEL provider: {raw}"
            )));
        }
        if prov != cfg.provider {
            cfg.model = cfg.by_agent.get(&prov).cloned().unwrap_or_default();
            cfg.provider = prov;
        }
    }
    Ok(cfg)
}

pub fn merge_model_selection_patch(
    current: &ModelSelection,
    current_by_agent: &BTreeMap<String, String>,
    patch: &ModelSelectionPatch,
) -> CoreResult<(ModelSelection, BTreeMap<String, String>)> {
    if patch.provider.is_none() && patch.model.is_none() && patch.effort.is_none() {
        return Err(CoreError::InvalidInput(
            "Provide at least one model selection field".to_string(),
        ));
    }
    let provider = match patch.provider.as_deref() {
        Some(raw) => {
            let norm = normalize_provider_id(raw);
            if !is_valid_provider(&norm) {
                return Err(CoreError::InvalidInput(format!(
                    "Invalid model provider: {raw}"
                )));
            }
            norm
        }
        None => current.provider.clone(),
    };
    let effort = match patch.effort.as_deref() {
        Some(raw) => {
            if !is_valid_effort(raw) {
                return Err(CoreError::InvalidInput(format!("Invalid effort: {raw}")));
            }
            raw.to_string()
        }
        None => current.effort.clone(),
    };
    if let Some(ref m) = patch.model
        && m.len() > 128
    {
        return Err(CoreError::InvalidInput("Model name too long".to_string()));
    }

    let mut remembered = current_by_agent.clone();
    if is_valid_provider(&current.provider) {
        remembered.insert(current.provider.clone(), current.model.clone());
    }
    let model = match patch.model.as_ref() {
        Some(m) => m.clone(),
        None if provider == current.provider => current.model.clone(),
        None => remembered.get(&provider).cloned().unwrap_or_default(),
    };
    remembered.insert(provider.clone(), model.clone());

    Ok((
        ModelSelection {
            provider,
            model,
            effort,
        },
        remembered,
    ))
}

pub fn resolve_gateway_config(
    cfg: &GatewayConfig,
    env: &BTreeMap<String, String>,
    bot_id: &str,
) -> Option<ResolvedGatewayConfig> {
    let is_main = bot_id == "main";
    let env_proxy = if is_main {
        ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
            .into_iter()
            .find_map(|k| env.get(k))
            .map(|s| s.trim())
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
            .map(ToOwned::to_owned)
    } else {
        None
    };
    let configured_proxy = (!cfg.proxy.trim().is_empty()).then(|| cfg.proxy.trim().to_string());

    let resolve_source = |raw_url: &str, format: &str, api_key: String, model: String| {
        let trimmed_url = raw_url.trim().trim_end_matches('/');
        if !trimmed_url.starts_with("http://") && !trimmed_url.starts_with("https://") {
            return None;
        }
        let host_part = trimmed_url
            .split_once("://")?
            .1
            .split(['/', '?', '#'])
            .next()
            .unwrap_or("");
        let host_no_auth = host_part.rsplit('@').next().unwrap_or(host_part);
        let host = if host_no_auth.starts_with('[') {
            host_no_auth.split(']').next().map(|h| format!("{h}]")).unwrap_or_default()
        } else {
            host_no_auth.split(':').next().unwrap_or("").to_string()
        };
        let is_loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1");
        if api_key.is_empty() && !is_loopback {
            return None;
        }
        let mut models: Vec<String> = cfg
            .models
            .iter()
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .collect();
        let selected = model.trim().to_string();
        if !selected.is_empty() && !models.contains(&selected) {
            models.insert(0, selected.clone());
        }
        let proxy = if is_loopback {
            None
        } else {
            configured_proxy.clone().or_else(|| env_proxy.clone())
        };
        Some(ResolvedGatewayConfig {
            format: format.to_string(),
            base_url: trimmed_url.to_string(),
            api_key,
            auth_header: cfg.auth_header.clone(),
            proxy,
            model: selected,
            models,
            max_tool_steps: cfg.max_tool_steps,
            effort_mode: cfg.effort_mode.clone(),
        })
    };

    let gw_env_key = if is_main {
        env.get("HERDR_BOT_GATEWAY_API_KEY")
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };

    if !cfg.base_url.trim().is_empty() {
        let key = if !cfg.api_key.trim().is_empty() {
            cfg.api_key.trim().to_string()
        } else if !cfg.api_key_env.trim().is_empty() {
            env.get(cfg.api_key_env.trim())
                .map(|s| s.trim().to_string())
                .unwrap_or_default()
        } else {
            gw_env_key
        };
        return resolve_source(&cfg.base_url, &cfg.format, key, cfg.model.clone());
    }
    if !is_main {
        return None;
    }
    if let Some(gw_url) = env.get("HERDR_BOT_GATEWAY_URL").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let fmt = match env.get("HERDR_BOT_GATEWAY_FORMAT").map(|s| s.trim()) {
            Some("openai") => "openai",
            _ => "anthropic",
        };
        let model = env
            .get("HERDR_BOT_GATEWAY_MODEL")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| cfg.model.clone());
        return resolve_source(gw_url, fmt, gw_env_key, model);
    }
    if let Some(anth_url) = env.get("ANTHROPIC_BASE_URL").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let key = env
            .get("ANTHROPIC_API_KEY")
            .or_else(|| env.get("ANTHROPIC_AUTH_TOKEN"))
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        return resolve_source(anth_url, "anthropic", key, cfg.model.clone());
    }
    if let Some(oai_url) = env.get("OPENAI_BASE_URL").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let key = env
            .get("OPENAI_API_KEY")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        return resolve_source(oai_url, "openai", key, cfg.model.clone());
    }
    None
}

pub fn collect_runtime_secrets(config: &BotConfig, env: &BTreeMap<String, String>) -> Vec<String> {
    let mut out = Vec::new();
    let mut push_unique = |s: String| {
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    };
    for s in &config.bot.dlp.secrets {
        push_unique(s.clone());
    }
    for v in config.bot.model.env.values() {
        push_unique(v.clone());
    }
    if !config.bot.gateway.api_key.is_empty() {
        push_unique(config.bot.gateway.api_key.clone());
    }
    for s in extract_proxy_secrets(&config.bot.gateway.proxy) {
        push_unique(s);
    }
    if let Some(gw) = resolve_gateway_config(&config.bot.gateway, env, &config.bot_id) {
        push_unique(gw.api_key);
        if let Some(ref p) = gw.proxy {
            for s in extract_proxy_secrets(p) {
                push_unique(s);
            }
        }
    }
    out
}

/// Builds the sanitized CLI process environment (isolated for non-main bots).
pub fn bot_cli_environment(
    config: &BotConfig,
    base_env: &BTreeMap<String, String>,
) -> HashMap<String, String> {
    if config.bot_id == "main" {
        let mut out: HashMap<String, String> = base_env
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (k, v) in &config.bot.model.env {
            out.insert(k.clone(), v.clone());
        }
        return out;
    }
    // Non-main bots receive a minimal allowlisted environment + explicit bot.toml credentials.
    let mut out = HashMap::new();
    for key in ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"] {
        if let Some(val) = base_env.get(key) {
            out.insert(key.to_string(), val.clone());
        }
    }
    out.insert(
        "HOME".to_string(),
        config.home.to_string_lossy().into_owned(),
    );
    for (k, v) in &config.bot.model.env {
        out.insert(k.clone(), v.clone());
    }
    out
}

pub struct ModelConfigRollback {
    path: PathBuf,
    previous_source: Option<String>,
    previous_mode: u32,
    written_dev: u64,
    written_ino: u64,
}

impl ModelConfigRollback {
    pub fn rollback(self) -> CoreResult<()> {
        let Ok(latest) = fs::symlink_metadata(&self.path) else {
            return Ok(());
        };
        if latest.dev() != self.written_dev || latest.ino() != self.written_ino {
            return Ok(());
        }
        match self.previous_source {
            None => {
                let _ = fs::remove_file(&self.path);
                Ok(())
            }
            Some(prev) => write_file_atomic(&self.path, prev.as_bytes(), self.previous_mode),
        }
    }
}

fn write_file_atomic(path: &Path, bytes: &[u8], mode: u32) -> CoreResult<()> {
    let tmp = path.with_extension(format!("toml.tmp.{}", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode & 0o777)
        .open(&tmp)
        .map_err(|e| CoreError::Internal(format!("Create {}: {e}", tmp.display())))?;
    if let Err(e) = file.write_all(bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(CoreError::Internal(format!("Write {}: {e}", tmp.display())));
    }
    drop(file);
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(CoreError::Internal(format!(
            "Rename {} -> {}: {e}",
            tmp.display(),
            path.display()
        )));
    }
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode & 0o777));
    Ok(())
}

/// Atomically updates `[model]` in `bot.toml` using `toml_edit`, preserving all comments,
/// formatting, and unrelated tables, returning the resolved selection and a rollback guard.
pub fn write_model_selection(
    bot_dir: &Path,
    patch: &ModelSelectionPatch,
) -> CoreResult<(ModelSelection, BTreeMap<String, String>, Option<ModelConfigRollback>)> {
    let path = bot_dir.join("bot.toml");
    let prev_meta = fs::symlink_metadata(&path).ok();
    let prev_mode = prev_meta
        .as_ref()
        .map(|m| m.mode() & 0o777)
        .unwrap_or(0o600);
    let previous_source = read_bot_file(&path)?;
    let source = previous_source.as_deref().unwrap_or("");

    let current_settings: BotSettings = toml::from_str(source)
        .map_err(|e| CoreError::InvalidInput(format!("Invalid bot.toml: {e}")))?;
    let current_sel = ModelSelection {
        provider: normalize_provider_id(&current_settings.model.provider),
        model: current_settings.model.model.clone(),
        effort: current_settings.model.effort.clone(),
    };
    let (next_sel, next_by_agent) =
        merge_model_selection_patch(&current_sel, &current_settings.model.by_agent, patch)?;

    let mut doc: DocumentMut = source
        .parse::<DocumentMut>()
        .map_err(|e| CoreError::Internal(format!("Parse bot.toml with toml_edit: {e}")))?;

    if !doc.contains_key("model") {
        let mut tbl = Table::new();
        tbl.set_implicit(false);
        doc["model"] = Item::Table(tbl);
    }
    if let Some(inline) = doc["model"].as_inline_table_mut() {
        inline.insert("provider", next_sel.provider.as_str().into());
        inline.insert("model", next_sel.model.as_str().into());
        inline.insert("effort", next_sel.effort.as_str().into());
        let mut by = toml_edit::InlineTable::new();
        for (k, v) in &next_by_agent {
            by.insert(k, v.as_str().into());
        }
        inline.insert("by_agent", toml_edit::Value::InlineTable(by));
    } else if let Some(tbl) = doc["model"].as_table_mut() {
        tbl["provider"] = value(next_sel.provider.as_str());
        tbl["model"] = value(next_sel.model.as_str());
        tbl["effort"] = value(next_sel.effort.as_str());
        if !tbl.contains_key("by_agent") {
            let mut by_tbl = Table::new();
            by_tbl.set_implicit(false);
            tbl["by_agent"] = Item::Table(by_tbl);
        }
        if let Some(by_inline) = tbl["by_agent"].as_inline_table_mut() {
            by_inline.clear();
            for (k, v) in &next_by_agent {
                by_inline.insert(k, v.as_str().into());
            }
        } else if let Some(by_tbl) = tbl["by_agent"].as_table_mut() {
            by_tbl.clear();
            for (k, v) in &next_by_agent {
                by_tbl[k] = value(v.as_str());
            }
        }
    } else {
        return Err(CoreError::Internal(
            "Expected [model] in bot.toml to be a table".to_string(),
        ));
    }

    let rendered = doc.to_string();
    // Validate round-trip parse before touching disk.
    let reparsed: BotSettings = toml::from_str(&rendered).map_err(|e| {
        CoreError::Internal(format!("Round-trip validation of bot.toml failed: {e}"))
    })?;
    if normalize_provider_id(&reparsed.model.provider) != next_sel.provider
        || reparsed.model.model != next_sel.model
        || reparsed.model.effort != next_sel.effort
        || reparsed.model.extra_allowed_tools != current_settings.model.extra_allowed_tools
        || reparsed.model.permission_mode != current_settings.model.permission_mode
        || reparsed.model.approval_timeout_ms != current_settings.model.approval_timeout_ms
    {
        return Err(CoreError::Internal(
            "Updated bot.toml did not preserve expected [model] fields".to_string(),
        ));
    }

    if previous_source.as_deref() == Some(rendered.as_str()) {
        return Ok((next_sel, next_by_agent, None));
    }

    write_file_atomic(&path, rendered.as_bytes(), prev_mode)?;
    let written = fs::symlink_metadata(&path)
        .map_err(|e| CoreError::Internal(format!("Stat written {}: {e}", path.display())))?;
    let rollback = ModelConfigRollback {
        path,
        previous_source,
        previous_mode: prev_mode,
        written_dev: written.dev(),
        written_ino: written.ino(),
    };
    Ok((next_sel, next_by_agent, Some(rollback)))
}

/// Atomically updates `[model].permission_mode` in `bot.toml` using `toml_edit`, preserving all
/// comments, formatting, and unrelated fields/tables.
pub fn write_permission_mode(
    bot_dir: &Path,
    bot_id: &str,
    mode: PermissionMode,
) -> CoreResult<(PermissionMode, Option<ModelConfigRollback>)> {
    validate_bot_permission_mode(bot_id, mode)?;
    let path = bot_dir.join("bot.toml");
    let prev_meta = fs::symlink_metadata(&path).ok();
    let prev_mode = prev_meta
        .as_ref()
        .map(|m| m.mode() & 0o777)
        .unwrap_or(0o600);
    let previous_source = read_bot_file(&path)?;
    let source = previous_source.as_deref().unwrap_or("");

    let current_settings: BotSettings = toml::from_str(source)
        .map_err(|e| CoreError::InvalidInput(format!("Invalid bot.toml: {e}")))?;
    let mut doc: DocumentMut = source
        .parse::<DocumentMut>()
        .map_err(|e| CoreError::Internal(format!("Parse bot.toml with toml_edit: {e}")))?;

    if !doc.contains_key("model") {
        let mut tbl = Table::new();
        tbl.set_implicit(false);
        doc["model"] = Item::Table(tbl);
    }
    if let Some(inline) = doc["model"].as_inline_table_mut() {
        inline.insert("permission_mode", mode.as_str().into());
    } else if let Some(tbl) = doc["model"].as_table_mut() {
        tbl["permission_mode"] = value(mode.as_str());
    } else {
        return Err(CoreError::Internal(
            "Expected [model] in bot.toml to be a table".to_string(),
        ));
    }

    let rendered = doc.to_string();
    let reparsed: BotSettings = toml::from_str(&rendered).map_err(|e| {
        CoreError::Internal(format!("Round-trip validation of bot.toml failed: {e}"))
    })?;
    if reparsed.model.permission_mode != mode
        || reparsed.model.provider != current_settings.model.provider
        || reparsed.model.model != current_settings.model.model
        || reparsed.model.effort != current_settings.model.effort
        || reparsed.model.extra_allowed_tools != current_settings.model.extra_allowed_tools
        || reparsed.model.approval_timeout_ms != current_settings.model.approval_timeout_ms
    {
        return Err(CoreError::Internal(
            "Updated bot.toml did not preserve expected [model] fields".to_string(),
        ));
    }

    if previous_source.as_deref() == Some(rendered.as_str()) {
        return Ok((mode, None));
    }

    write_file_atomic(&path, rendered.as_bytes(), prev_mode)?;
    let written = fs::symlink_metadata(&path)
        .map_err(|e| CoreError::Internal(format!("Stat written {}: {e}", path.display())))?;
    let rollback = ModelConfigRollback {
        path,
        previous_source,
        previous_mode: prev_mode,
        written_dev: written.dev(),
        written_ino: written.ino(),
    };
    Ok((mode, Some(rollback)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_isolation_defaults_by_bot_and_validates_overrides() {
        let root = std::env::temp_dir().join(format!("herdr-worker-cfg-{}", Uuid::new_v4()));
        let main = root.join("main");
        let review = root.join("review");
        fs::create_dir_all(&main).unwrap();
        fs::create_dir_all(&review).unwrap();

        assert_eq!(read_bot_settings(&main).unwrap().worker.isolation, Some(WorkerIsolation::Host));
        assert_eq!(read_bot_settings(&review).unwrap().worker.isolation, Some(WorkerIsolation::Sandbox));

        fs::write(main.join("bot.toml"), "[worker]\nisolation = \"sandbox\"\n").unwrap();
        fs::write(review.join("bot.toml"), "[worker]\nisolation = \"host\"\n").unwrap();
        assert_eq!(read_bot_settings(&main).unwrap().worker.isolation, Some(WorkerIsolation::Sandbox));
        assert_eq!(read_bot_settings(&review).unwrap().worker.isolation, Some(WorkerIsolation::Host));

        fs::write(review.join("bot.toml"), "[worker]\nisolation = \"invalid\"\n").unwrap();
        assert!(matches!(read_bot_settings(&review), Err(CoreError::InvalidInput(_))));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn write_model_selection_preserves_comments_and_supports_rollback() {
        let dir = std::env::temp_dir().join(format!("herdr-core-cfg-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let initial = "\
# Top comment must survive
name = \"Custom Bot\"

[model]
# Keep this comment
provider = \"codex\"
model = \"gpt-5.4\"
strict_mcp = true
timeout_ms = 90000

[dlp]
secrets = [\"top-secret\"]
";
        fs::write(dir.join("bot.toml"), initial).unwrap();

        let (sel, by_agent, rb) = write_model_selection(
            &dir,
            &ModelSelectionPatch {
                provider: Some("claude".into()),
                model: Some("sonnet".into()),
                effort: Some("high".into()),
            },
        )
        .unwrap();
        assert_eq!(sel.provider, "claude");
        assert_eq!(sel.model, "sonnet");
        assert_eq!(sel.effort, "high");
        assert_eq!(by_agent.get("codex").map(String::as_str), Some("gpt-5.4"));
        assert_eq!(by_agent.get("claude").map(String::as_str), Some("sonnet"));

        let after = fs::read_to_string(dir.join("bot.toml")).unwrap();
        assert!(after.contains("# Top comment must survive"));
        assert!(after.contains("# Keep this comment"));
        assert!(after.contains("timeout_ms = 90000"));
        assert!(after.contains("top-secret"));

        // Rollback restores original file verbatim.
        rb.unwrap().rollback().unwrap();
        assert_eq!(fs::read_to_string(dir.join("bot.toml")).unwrap(), initial);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_bot_file_under_rejects_ancestor_dir_symlink_and_traversal() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!("herdr-symlink-test-{}", Uuid::new_v4()));
        let mem_dir = root.join("memory");
        let outside = root.join("outside");
        fs::create_dir_all(mem_dir.join("knowledge")).unwrap();
        fs::create_dir_all(outside.join("review")).unwrap();
        fs::write(outside.join("review/MEMORY.md"), "SECRET_OUTSIDE").unwrap();
        fs::write(mem_dir.join("knowledge/safe.md"), "SAFE_CONTENT").unwrap();

        // Legitimate regular file inside root succeeds.
        assert_eq!(
            read_bot_file_under(&mem_dir, &mem_dir.join("knowledge/safe.md"))
                .unwrap()
                .as_deref(),
            Some("SAFE_CONTENT")
        );

        // Ancestor directory symlink (`memory/bots -> outside`) is rejected even though
        // the leaf `MEMORY.md` itself is a regular file!
        symlink(&outside, mem_dir.join("bots")).unwrap();
        let err = read_bot_file_under(&mem_dir, &mem_dir.join("bots/review/MEMORY.md"))
            .expect_err("ancestor symlink must be rejected");
        assert!(
            matches!(err, CoreError::InvalidInput(_)),
            "expected InvalidInput, got {err:?}"
        );

        // Lexical `..` traversal escaping root is rejected.
        let esc = read_bot_file_under(&mem_dir, &mem_dir.join("../outside/review/MEMORY.md"))
            .expect_err("path traversal must be rejected");
        assert!(matches!(esc, CoreError::InvalidInput(_)));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn normalize_extra_allowed_tools_validates_syntax_limits_and_dedups() {
        // Valid rules, ASCII space trimming, balanced nested parens, and order-preserving dedup.
        let valid = vec![
            " Bash(km --version) ".to_string(),
            "Bash(km get *)".to_string(),
            "Read".to_string(),
            "mcp__herdr-bot__*".to_string(),
            "WebFetch(domain:example.com)".to_string(),
            "Bash(km get (v1))".to_string(),
            "Bash(km --version)".to_string(),
        ];
        assert_eq!(
            normalize_extra_allowed_tools(&valid).unwrap(),
            vec![
                "Bash(km --version)",
                "Bash(km get *)",
                "Read",
                "mcp__herdr-bot__*",
                "WebFetch(domain:example.com)",
                "Bash(km get (v1))",
            ]
        );

        // Max count boundary: 32 allowed, 33 rejected.
        let thirty_two: Vec<String> = (0..MAX_EXTRA_ALLOWED_TOOLS_COUNT)
            .map(|i| format!("Bash(km get {i})"))
            .collect();
        assert_eq!(
            normalize_extra_allowed_tools(&thirty_two).unwrap().len(),
            MAX_EXTRA_ALLOWED_TOOLS_COUNT
        );
        let mut thirty_three = thirty_two.clone();
        thirty_three.push("Bash(km get 32)".to_string());
        assert!(matches!(
            normalize_extra_allowed_tools(&thirty_three),
            Err(CoreError::InvalidInput(_))
        ));

        // Single-item byte limit: 512 allowed, 513 rejected.
        let prefix = "Bash(km get ";
        let exact_512 = format!("{prefix}{})", "a".repeat(MAX_EXTRA_ALLOWED_TOOL_BYTES - prefix.len() - 1));
        assert_eq!(exact_512.len(), MAX_EXTRA_ALLOWED_TOOL_BYTES);
        assert!(normalize_extra_allowed_tools(&[exact_512]).is_ok());
        let over_512 = format!("{prefix}{})", "a".repeat(MAX_EXTRA_ALLOWED_TOOL_BYTES - prefix.len()));
        assert_eq!(over_512.len(), MAX_EXTRA_ALLOWED_TOOL_BYTES + 1);
        assert!(matches!(
            normalize_extra_allowed_tools(&[over_512]),
            Err(CoreError::InvalidInput(_))
        ));

        // Total comma-joined byte limit: 8192 allowed, 8193 rejected.
        // 16 entries * 511 + 15 commas = 8176 + 15 = 8191; make last entry 512 -> 8192 exact.
        let mut total_8192: Vec<String> = (0..15)
            .map(|i| {
                let p = format!("Bash(km g{i:02} ");
                format!("{p}{})", "x".repeat(511 - p.len() - 1))
            })
            .collect();
        let last_p = "Bash(km g15 ";
        total_8192.push(format!("{last_p}{})", "x".repeat(512 - last_p.len() - 1)));
        let joined_len = normalize_extra_allowed_tools(&total_8192)
            .unwrap()
            .join(",")
            .len();
        assert_eq!(joined_len, MAX_EXTRA_ALLOWED_TOOLS_TOTAL_BYTES);

        let mut total_over = total_8192;
        total_over.push("Read".to_string());
        assert!(matches!(
            normalize_extra_allowed_tools(&total_over),
            Err(CoreError::InvalidInput(_))
        ));

        // Invalid syntax, smuggling, control chars, bare Bash, wildcards, shell operators.
        let rejected = [
            "",
            "   ",
            "Read,Write",
            "Bash(km get a,b)",
            "\tRead",
            "Read\n",
            "Bash(km\rget)",
            "Read\0",
            "Read\x7f",
            "--dangerously-skip-permissions",
            "-p",
            "*",
            "123Tool",
            "Read/Write",
            "Bash()",
            "Bash(   )",
            "WebFetch(  )",
            "Bash(km get *",
            "Bash(km get *))",
            "Bash(km (get *)",
            "Read)",
            "Bash(km get *) Write",
            "Bash(km get *) Write(foo)",
            "Bash",
            " Bash ",
            "Bash(*)",
            "Bash(:*)",
            "Bash(**)",
            "Bash( * )",
            "Bash( : * )",
            "Bash(km get 1; rm -rf /)",
            "Bash(km get 1 && rm -rf /)",
            "Bash(km get 1 || true)",
            "Bash(km get 1 | cat)",
            "Bash(km get `id`)",
            "Bash(km get $(id))",
            "Bash(km get 1 > /tmp/out)",
            "Bash(km get 1 < /tmp/in)",
        ];
        for bad in rejected {
            let res = normalize_extra_allowed_tools(&[bad.to_string()]);
            assert!(
                matches!(res, Err(CoreError::InvalidInput(_))),
                "expected InvalidInput for {bad:?}, got {res:?}"
            );
        }
    }

    #[test]
    fn non_main_bot_rejects_non_empty_extra_allowed_tools() {
        let root = std::env::temp_dir().join(format!("herdr-nonmain-tools-{}", Uuid::new_v4()));
        let state_dir = root.join("state");
        let config_dir = root.join("config");
        let main_dir = config_dir.join("bots/main");
        let ops_dir = config_dir.join("bots/ops");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&main_dir).unwrap();
        fs::create_dir_all(&ops_dir).unwrap();

        // Main bot with valid extra_allowed_tools succeeds.
        fs::write(
            main_dir.join("bot.toml"),
            "[model]\nprovider = \"claude\"\nextra_allowed_tools = [\"Bash(km --version)\", \"Bash(km get *)\"]\n",
        )
        .unwrap();
        let main_cfg = load_bot_config(&config_dir, &state_dir, "main").unwrap();
        assert_eq!(
            main_cfg.bot.model.extra_allowed_tools,
            vec!["Bash(km --version)", "Bash(km get *)"]
        );

        // Non-main bot with empty extra_allowed_tools succeeds.
        fs::write(
            ops_dir.join("bot.toml"),
            "name = \"ops\"\n[model]\nextra_allowed_tools = []\n",
        )
        .unwrap();
        assert!(load_bot_config(&config_dir, &state_dir, "ops").is_ok());
        assert!(describe_bot(&ops_dir, "ops").is_ok());

        // Non-main bot with non-empty extra_allowed_tools is rejected in both load_bot_config & describe_bot.
        fs::write(
            ops_dir.join("bot.toml"),
            "name = \"ops\"\n[model]\nextra_allowed_tools = [\"Bash(km --version)\"]\n",
        )
        .unwrap();
        let err_load = load_bot_config(&config_dir, &state_dir, "ops").unwrap_err();
        assert!(matches!(err_load, CoreError::InvalidInput(_)));
        let msg_load = err_load.to_string();
        assert!(msg_load.contains("model.extra_allowed_tools"), "got {msg_load}");
        assert!(msg_load.contains("main"), "got {msg_load}");

        let err_desc = describe_bot(&ops_dir, "ops").unwrap_err();
        assert!(matches!(err_desc, CoreError::InvalidInput(_)));
        assert!(err_desc.to_string().contains("model.extra_allowed_tools"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_model_selection_preserves_extra_allowed_tools_in_all_toml_forms() {
        let dir = std::env::temp_dir().join(format!("herdr-extra-tools-write-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let patch = ModelSelectionPatch {
            provider: Some("claude".into()),
            model: Some("sonnet".into()),
            effort: Some("high".into()),
        };

        // 1. Single-line array under [model].
        fs::write(
            dir.join("bot.toml"),
            "[model]\nprovider = \"codex\"\nextra_allowed_tools = [\"Bash(km --version)\", \"Bash(km get *)\"]\n",
        )
        .unwrap();
        write_model_selection(&dir, &patch).unwrap();
        let parsed1 = read_bot_settings(&dir).unwrap();
        assert_eq!(parsed1.model.provider, "claude");
        assert_eq!(
            parsed1.model.extra_allowed_tools,
            vec!["Bash(km --version)", "Bash(km get *)"]
        );

        // 2. Multi-line commented array under [model].
        let multiline = "\
[model]
provider = \"codex\"
extra_allowed_tools = [
  # version check
  \"Bash(km --version)\",
  # read-only doc fetch
  \"Bash(km get *)\",
]
";
        fs::write(dir.join("bot.toml"), multiline).unwrap();
        write_model_selection(&dir, &patch).unwrap();
        let raw2 = fs::read_to_string(dir.join("bot.toml")).unwrap();
        assert!(raw2.contains("# version check"));
        assert!(raw2.contains("# read-only doc fetch"));
        let parsed2 = read_bot_settings(&dir).unwrap();
        assert_eq!(
            parsed2.model.extra_allowed_tools,
            vec!["Bash(km --version)", "Bash(km get *)"]
        );

        // 3. Inline [model] table.
        let inline = "model = { provider = \"codex\", extra_allowed_tools = [\"Bash(km --version)\", \"Bash(km search *)\"] }\n";
        fs::write(dir.join("bot.toml"), inline).unwrap();
        write_model_selection(&dir, &patch).unwrap();
        let parsed3 = read_bot_settings(&dir).unwrap();
        assert_eq!(parsed3.model.provider, "claude");
        assert_eq!(
            parsed3.model.extra_allowed_tools,
            vec!["Bash(km --version)", "Bash(km search *)"]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_bot_settings_handles_zero_small_and_capped_timeout_ms() {
        let dir = std::env::temp_dir().join(format!("herdr-timeout-cfg-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // Default when omitted.
        fs::write(dir.join("bot.toml"), "[model]\nprovider = \"gateway\"\n").unwrap();
        assert_eq!(read_bot_settings(&dir).unwrap().model.timeout_ms, DEFAULT_TIMEOUT_MS);

        // 0 disables turn timeout (must NOT be clamped to 1_000).
        fs::write(dir.join("bot.toml"), "[model]\ntimeout_ms = 0\n").unwrap();
        assert_eq!(read_bot_settings(&dir).unwrap().model.timeout_ms, 0);

        // Small positive integer is preserved verbatim (aligned with TS schema).
        fs::write(dir.join("bot.toml"), "[model]\ntimeout_ms = 80\n").unwrap();
        assert_eq!(read_bot_settings(&dir).unwrap().model.timeout_ms, 80);

        // Values above MAX_TIMEOUT_MS are capped cleanly.
        fs::write(dir.join("bot.toml"), "[model]\ntimeout_ms = 5000000000\n").unwrap();
        assert_eq!(read_bot_settings(&dir).unwrap().model.timeout_ms, MAX_TIMEOUT_MS);

        // Negative values are rejected.
        fs::write(dir.join("bot.toml"), "[model]\ntimeout_ms = -1\n").unwrap();
        assert!(matches!(read_bot_settings(&dir), Err(CoreError::InvalidInput(_))));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn permission_mode_validation_bounds_and_atomic_write() {
        let dir = std::env::temp_dir().join(format!("herdr-perm-cfg-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // Default when omitted.
        fs::write(dir.join("bot.toml"), "# comment\n[model]\nprovider = \"claude\"\nmodel = \"sonnet\"\n").unwrap();
        let settings = read_bot_settings(&dir).unwrap();
        assert_eq!(settings.model.permission_mode, PermissionMode::None);
        assert_eq!(settings.model.approval_timeout_ms, DEFAULT_APPROVAL_TIMEOUT_MS);

        // Non-main bots cannot enable ask or auto.
        assert!(validate_bot_permission_mode("main", PermissionMode::Ask).is_ok());
        assert!(validate_bot_permission_mode("main", PermissionMode::Auto).is_ok());
        assert!(validate_bot_permission_mode("worker", PermissionMode::None).is_ok());
        assert!(matches!(
            validate_bot_permission_mode("worker", PermissionMode::Ask),
            Err(CoreError::InvalidInput(_))
        ));
        assert!(matches!(
            validate_bot_permission_mode("worker", PermissionMode::Auto),
            Err(CoreError::InvalidInput(_))
        ));

        // Approval timeout bounds: 5_000..=3_600_000.
        assert!(validate_approval_timeout_ms(MIN_APPROVAL_TIMEOUT_MS - 1).is_err());
        assert_eq!(
            validate_approval_timeout_ms(MIN_APPROVAL_TIMEOUT_MS).unwrap(),
            MIN_APPROVAL_TIMEOUT_MS
        );
        assert_eq!(
            validate_approval_timeout_ms(MAX_APPROVAL_TIMEOUT_MS).unwrap(),
            MAX_APPROVAL_TIMEOUT_MS
        );
        assert!(validate_approval_timeout_ms(MAX_APPROVAL_TIMEOUT_MS + 1).is_err());

        // Effective mode requires main + user turn + claude/claude-carbon.
        assert_eq!(
            effective_permission_mode("main", "user", "claude", PermissionMode::Ask),
            PermissionMode::Ask
        );
        assert_eq!(
            effective_permission_mode("main", "user", "claude-carbon", PermissionMode::Ask),
            PermissionMode::Ask
        );
        assert_eq!(
            effective_permission_mode("main", "user", "codex", PermissionMode::Ask),
            PermissionMode::None
        );
        assert_eq!(
            effective_permission_mode("main", "reflection", "claude", PermissionMode::Ask),
            PermissionMode::None
        );
        assert_eq!(
            effective_permission_mode("main", "user", "claude", PermissionMode::Auto),
            PermissionMode::Auto
        );
        assert_eq!(
            effective_permission_mode("worker", "user", "claude", PermissionMode::Auto),
            PermissionMode::None
        );
        assert_eq!(
            effective_permission_mode("worker", "user", "claude", PermissionMode::Ask),
            PermissionMode::None
        );

        // write_permission_mode preserves comments/fields and write_model_selection keeps permission_mode + approval_timeout_ms.
        fs::write(
            dir.join("bot.toml"),
            "# keep comment\n[model]\nprovider = \"claude\"\nmodel = \"sonnet\"\napproval_timeout_ms = 60000\nextra_allowed_tools = [\"WebSearch\"]\n",
        )
        .unwrap();
        let (mode, rb) = write_permission_mode(&dir, "main", PermissionMode::Ask).unwrap();
        assert_eq!(mode, PermissionMode::Ask);
        assert!(rb.is_some());
        let raw = fs::read_to_string(dir.join("bot.toml")).unwrap();
        assert!(raw.contains("# keep comment"));
        let after = read_bot_settings(&dir).unwrap();
        assert_eq!(after.model.permission_mode, PermissionMode::Ask);
        assert_eq!(after.model.approval_timeout_ms, 60_000);
        assert_eq!(after.model.extra_allowed_tools, vec!["WebSearch"]);

        let patch = ModelSelectionPatch {
            provider: Some("claude-carbon".into()),
            model: Some("opus".into()),
            effort: None,
        };
        let _ = write_model_selection(&dir, &patch).unwrap();
        let after_model = read_bot_settings(&dir).unwrap();
        assert_eq!(after_model.model.provider, "claude-carbon");
        assert_eq!(after_model.model.model, "opus");
        assert_eq!(after_model.model.permission_mode, PermissionMode::Ask);
        assert_eq!(after_model.model.approval_timeout_ms, 60_000);

        let _ = fs::remove_dir_all(&dir);
    }
}
