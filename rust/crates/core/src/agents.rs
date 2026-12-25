use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use herdr_bot_protocol::HerdrExternalAgent;
use serde_json::{Value, json};

use crate::config::{BotAgentLaunchConfig, WorkerIsolation};
use crate::redact::{sha256_hex, strip_vt};
use crate::{CoreError, CoreResult};

pub const BUILTIN_CLI_AGENT_IDS: &[&str] = &[
    "claude",
    "claude-carbon",
    "codex",
    "agy",
    "gemini",
];

pub const AGY_FALLBACK: &str = "/opt/homebrew/bin/agy";

const WHENCE_BEGIN: &str = "__HERDR_WHENCE_BEGIN__";
const WHENCE_END: &str = "__HERDR_WHENCE_END__";
const FN_START_PREFIX: &str = "__HERDR_FN_START__ ";
const FN_END: &str = "__HERDR_FN_END__";

const WHENCE_PROBE_SCRIPT: &str = "\
printf '__HERDR_WHENCE_BEGIN__\\n'
whence -w claude claude-carbon codex agy gemini
for __hb_cmd in claude claude-carbon codex agy gemini; do
  if [[ \"$(whence -w \"$__hb_cmd\" 2>/dev/null)\" == *\": function\" ]]; then
    printf '__HERDR_FN_START__ %s\\n' \"$__hb_cmd\"; whence -f \"$__hb_cmd\" 2>/dev/null; printf '\\n__HERDR_FN_END__\\n'
  fi; done; printf '__HERDR_WHENCE_END__\\n'";

const MAX_HERDR_JSON_BYTES: u64 = 1_048_576;
const DEFAULT_DISCOVERY_TTL: Duration = Duration::from_secs(30);
const DEFAULT_SHELL_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const DEFAULT_SHELL_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);
const MAX_CACHE_ENTRIES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCliLaunch {
    pub id: String,
    pub protocol: String,
    pub command: String,
    pub argv_prefix: Vec<String>,
    pub source: String,
    pub display_target: String,
    pub launch_signature: String,
    pub env_overrides: BTreeMap<String, String>,
    pub models: Option<Vec<String>>,
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HerdrMenuAgentMeta {
    pub name: String,
    pub installed: bool,
    pub run: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct HerdrAgentDiscoveryResult {
    pub launches: HashMap<String, ResolvedCliLaunch>,
    pub herdr_extras: Vec<HerdrExternalAgent>,
    #[allow(dead_code)]
    pub menu_meta: HashMap<String, HerdrMenuAgentMeta>,
}

#[derive(Debug, Clone)]
pub struct ShellCommandInfo {
    pub kind: String,
    pub definition: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DiscoverAgentsOptions<'a> {
    pub bot_id: &'a str,
    pub home_dir: &'a Path,
    pub herdr_app_home: Option<PathBuf>,
    pub path_env: &'a str,
    pub zdotdir: Option<&'a Path>,
    pub bot_agents: &'a BTreeMap<String, BotAgentLaunchConfig>,
    pub allow_shell_launcher: bool,
    pub shell_probe_timeout: Duration,
    pub disable_cache: bool,
}

#[derive(Clone)]
struct ShellCacheEntry {
    mtime: Option<i128>,
    expires_at: Instant,
    result: HashMap<String, ShellCommandInfo>,
}

#[derive(Clone)]
struct DiscoveryCacheEntry {
    expires_at: Instant,
    result: HerdrAgentDiscoveryResult,
}

fn shell_probe_cache() -> &'static Mutex<HashMap<String, ShellCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, ShellCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn discovery_cache() -> &'static Mutex<HashMap<String, DiscoveryCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, DiscoveryCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn builtin_cli_protocol(id: &str) -> Option<&'static str> {
    match id {
        "claude" | "claude-carbon" => Some("claude"),
        "codex" => Some("codex"),
        "agy" => Some("agy"),
        "gemini" => Some("gemini"),
        _ => None,
    }
}

pub fn is_builtin_cli_agent_id(id: &str) -> bool {
    builtin_cli_protocol(id).is_some()
}

pub fn canonical_agent_key(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    if norm == "antigravity" {
        "agy".to_string()
    } else {
        norm
    }
}

fn shell_function_script(id: &str) -> Option<&'static str> {
    match id {
        "claude" => Some("claude \"$@\""),
        "claude-carbon" => Some("claude-carbon \"$@\""),
        "codex" => Some("codex \"$@\""),
        "agy" => Some("agy \"$@\""),
        "gemini" => Some("gemini \"$@\""),
        _ => None,
    }
}

fn is_safe_single_line(s: &str) -> bool {
    !s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn is_safe_non_empty_arg(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 4096 && is_safe_single_line(s)
}

fn is_safe_arg(s: &str) -> bool {
    s.len() <= 4096 && is_safe_single_line(s)
}

fn is_safe_env_key(k: &str) -> bool {
    let bytes = k.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

pub fn parse_safe_env_overrides(
    overrides: &BTreeMap<String, String>,
) -> CoreResult<BTreeMap<String, String>> {
    if overrides.iter().any(|(key, value)| {
        !is_safe_env_key(key) || value.encode_utf16().count() > 4096 || !is_safe_single_line(value)
    }) {
        return Err(CoreError::InvalidInput("Invalid agent environment overrides".into()));
    }
    Ok(overrides.clone())
}

fn sanitize_display(text: &str, max_len: usize) -> String {
    strip_vt(text)
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max_len)
        .collect()
}

pub fn compute_launch_signature(
    command: &str,
    argv_prefix: &[String],
    source: &str,
    env_overrides: &BTreeMap<String, String>,
    definition_hash: Option<&str>,
) -> String {
    let env_digests: Vec<_> = env_overrides
        .iter()
        .map(|(key, value)| (key, sha256_hex(value.as_bytes())))
        .collect();
    let mut obj = BTreeMap::from([
        ("argvPrefix", json!(argv_prefix)),
        ("command", json!(command)),
        ("envOverrides", json!(env_digests)),
        ("source", json!(source)),
    ]);
    if let Some(dh) = definition_hash {
        obj.insert("definitionHash", json!(dh));
    }
    sha256_hex(&serde_json::to_vec(&obj).expect("serializable launch signature"))[..16].to_string()
}

fn stat_mtime_ns(path: &Path) -> Option<i128> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() {
        return Some(-1);
    }
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(SystemTime::UNIX_EPOCH).ok()?;
    Some(dur.as_nanos() as i128)
}

fn read_safe_json_file(path: &Path) -> Option<Value> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    // SAFETY: getuid takes no arguments.
    if meta.uid() != unsafe { libc::getuid() } {
        return None;
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let actual = file.metadata().ok()?;
    if !actual.is_file()
        || actual.dev() != meta.dev()
        || actual.ino() != meta.ino()
        || actual.len() > MAX_HERDR_JSON_BYTES
    {
        return None;
    }
    let mut text = String::new();
    file.read_to_string(&mut text).ok()?;
    serde_json::from_str(&text).ok()
}

fn is_executable_regular_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    meta.is_file() && (meta.permissions().mode() & 0o111 != 0)
}

pub fn find_executable_in_path(command: &str, path_env: &str) -> Option<String> {
    if command.is_empty() || path_env.is_empty() {
        return None;
    }
    for dir in std::env::split_paths(path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(command);
        if is_executable_regular_file(&candidate) {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

fn parse_safe_run_array(raw: &Value) -> Option<Vec<String>> {
    let arr = raw.as_array()?;
    if arr.is_empty() || arr.len() > 64 {
        return None;
    }
    let first = arr[0].as_str()?;
    if !is_safe_non_empty_arg(first) {
        return None;
    }
    let mut out = vec![first.trim().to_string()];
    for item in &arr[1..] {
        let s = item.as_str()?;
        if !is_safe_arg(s) {
            return None;
        }
        out.push(s.to_string());
    }
    Some(out)
}

struct ParsedProgram {
    name: String,
    has_run_field: bool,
    run: Option<Vec<String>>,
}

fn parse_programs_json(raw: Option<&Value>) -> HashMap<String, ParsedProgram> {
    let mut out = HashMap::new();
    let Some(programs) = raw.and_then(|v| v.get("programs")).and_then(Value::as_object) else {
        return out;
    };
    for (raw_key, raw_entry) in programs {
        let Some(entry) = raw_entry.as_object() else {
            continue;
        };
        let key = raw_key.trim().to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }
        let configured_run = entry.get("run").filter(|value| !value.is_null());
        let has_run_field = configured_run.is_some();
        let run = configured_run.and_then(parse_safe_run_array);
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| is_safe_non_empty_arg(s))
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| raw_key.trim().to_string());
        out.insert(
            key,
            ParsedProgram {
                name,
                has_run_field,
                run,
            },
        );
    }
    out
}

fn parse_shared_menu_agents(raw: Option<&Value>) -> HashMap<String, HerdrMenuAgentMeta> {
    let mut out = HashMap::new();
    let Some(scope_val) = raw
        .and_then(|v| v.get("new-menu.agents"))
        .and_then(|v| v.get(""))
    else {
        return out;
    };

    let mut add_entry = |raw_key: &str, obj: &serde_json::Map<String, Value>| {
        let key = canonical_agent_key(raw_key);
        if key.is_empty() || (out.contains_key(&key) && raw_key.trim().to_ascii_lowercase() != key) {
            return;
        }
        let run = if let Some(r) = obj.get("run") {
            parse_safe_run_array(r).unwrap_or_default()
        } else if let Some(cmd) = obj.get("command").and_then(Value::as_str).filter(|s| is_safe_non_empty_arg(s)) {
            let mut v = vec![cmd.trim().to_string()];
            if let Some(args) = obj.get("args").and_then(Value::as_array)
                && args.iter().all(|a| a.as_str().is_some_and(is_safe_arg))
            {
                v.extend(args.iter().filter_map(Value::as_str).map(ToOwned::to_owned));
            }
            v
        } else {
            Vec::new()
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| is_safe_non_empty_arg(s))
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| key.clone());
        let installed = obj.get("installed").and_then(Value::as_bool) == Some(true);
        out.insert(
            key,
            HerdrMenuAgentMeta {
                name,
                installed,
                run,
            },
        );
    };

    if let Some(list) = scope_val
        .as_array()
        .or_else(|| scope_val.get("agents").and_then(Value::as_array))
    {
        for item in list {
            if let Some(obj) = item.as_object()
                && let Some(raw_key) = obj
                    .get("key")
                    .or_else(|| obj.get("id"))
                    .and_then(Value::as_str)
                    .filter(|s| is_safe_non_empty_arg(s))
            {
                add_entry(raw_key, obj);
            }
        }
        return out;
    }
    if let Some(rec) = scope_val.as_object() {
        for (raw_key, val) in rec {
            if let Some(obj) = val.as_object() {
                add_entry(raw_key, obj);
            }
        }
    }
    out
}

pub fn parse_shell_probe_output(stdout: &str) -> HashMap<String, ShellCommandInfo> {
    let scoped = match stdout.find(WHENCE_BEGIN) {
        Some(begin) => {
            let after = &stdout[begin + WHENCE_BEGIN.len()..];
            match after.find(WHENCE_END) {
                Some(end) => &after[..end],
                None => after,
            }
        }
        None => stdout,
    };

    let mut entries: HashMap<String, ShellCommandInfo> = HashMap::new();
    let mut active_fn: Option<String> = None;
    let mut fn_buf: Vec<&str> = Vec::new();

    for raw_line in scoped.lines() {
        if let Some(ref active) = active_fn {
            if raw_line.trim() == FN_END {
                if let Some(entry) = entries.get_mut(active) {
                    entry.definition = Some(fn_buf.join("\n").trim().to_string());
                }
                active_fn = None;
                fn_buf.clear();
            } else {
                fn_buf.push(raw_line);
            }
            continue;
        }
        if let Some(name) = raw_line.strip_prefix(FN_START_PREFIX) {
            let trimmed = name.trim();
            if is_builtin_cli_agent_id(trimmed) {
                active_fn = Some(trimmed.to_string());
                fn_buf.clear();
                entries
                    .entry(trimmed.to_string())
                    .or_insert_with(|| ShellCommandInfo {
                        kind: "function".to_string(),
                        definition: None,
                    });
            }
            continue;
        }
        if let Some((name, kind)) = raw_line.trim().split_once(':') {
            let name = name.trim();
            let kind = kind.trim();
            if is_builtin_cli_agent_id(name)
                && matches!(
                    kind,
                    "function" | "command" | "alias" | "builtin" | "reserved" | "hashed" | "none"
                )
            {
                let entry = entries
                    .entry(name.to_string())
                    .or_insert_with(|| ShellCommandInfo {
                        kind: kind.to_string(),
                        definition: None,
                    });
                entry.kind = kind.to_string();
            }
        }
    }
    entries
}

fn default_probe_shell(
    home_dir: &Path,
    zdotdir: Option<&Path>,
    timeout: Duration,
) -> Option<HashMap<String, ShellCommandInfo>> {
    if !Path::new("/bin/zsh").exists() {
        return None;
    }
    let cwd = if home_dir.is_dir() {
        home_dir
    } else {
        Path::new("/")
    };
    let mut cmd = Command::new("/bin/zsh");
    cmd.args(["-lic", WHENCE_PROBE_SCRIPT])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    cmd.env("HOME", home_dir);
    if let Some(zd) = zdotdir {
        cmd.env("ZDOTDIR", zd);
    }

    // Detach the interactive probe from the daemon's controlling terminal.
    #[cfg(unix)]
    // SAFETY: The child hook only calls the async-signal-safe setsid and reads errno on failure.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let mut child = cmd.spawn().ok()?;
    let mut stdout_pipe = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut limited = (&mut stdout_pipe).take(256 * 1024);
        let _ = limited.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => break None,
        }
    };
    let stdout = reader.join().ok()?;
    let st = status?;
    if !st.success() || !stdout.contains(WHENCE_BEGIN) || !stdout.contains(WHENCE_END) {
        return None;
    }
    Some(parse_shell_probe_output(&stdout))
}

fn resolve_shell_probe(
    home_dir: &Path,
    shell_dir: &Path,
    path_env: &str,
    mtime: Option<i128>,
    timeout: Duration,
    disable_cache: bool,
) -> (Instant, HashMap<String, ShellCommandInfo>) {
    let now = Instant::now();
    let key = format!(
        "{}\0{}\0{}\0{}",
        home_dir.display(),
        shell_dir.display(),
        path_env,
        timeout.as_millis()
    );
    let previous = if !disable_cache {
        shell_probe_cache()
            .lock()
            .ok()
            .and_then(|map| map.get(&key).cloned())
    } else {
        None
    };

    if let Some(ref prev) = previous
        && prev.mtime == mtime
        && prev.expires_at > now
    {
        return (prev.expires_at, prev.result.clone());
    }

    let fresh = default_probe_shell(home_dir, Some(shell_dir), timeout);
    let (expires_at, result) = match fresh {
        Some(res) => (now + DEFAULT_SHELL_CACHE_TTL, res),
        // Critical: on probe timeout/failure, preserve last valid shell launcher!
        None => (
            now + DEFAULT_DISCOVERY_TTL,
            previous.map(|p| p.result).unwrap_or_default(),
        ),
    };

    if !disable_cache
        && let Ok(mut guard) = shell_probe_cache().lock()
    {
        if guard.len() >= MAX_CACHE_ENTRIES && !guard.contains_key(&key) {
            guard.clear();
        }
        guard.insert(
            key,
            ShellCacheEntry {
                mtime,
                expires_at,
                result: result.clone(),
            },
        );
    }
    (expires_at, result)
}

fn extract_function_target_hint(definition: &str, home_dir: &Path) -> Option<String> {
    let home_prefix = {
        let s = home_dir.to_string_lossy();
        if s.ends_with('/') {
            s.into_owned()
        } else {
            format!("{s}/")
        }
    };
    let clean = strip_vt(definition);
    let mut fallback: Option<String> = None;
    for raw_line in clean.lines() {
        let line = raw_line.split(" #").next().unwrap_or(raw_line).trim();
        if line.is_empty()
            || line.starts_with('#')
            || line == "{"
            || line == "}"
            || line.ends_with("() {")
            || line.ends_with("()")
        {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        let mut idx = 0;
        while idx < tokens.len()
            && (tokens[idx].contains('=')
                || matches!(
                    tokens[idx],
                    "command" | "exec" | "builtin" | "nohup" | "env" | "time"
                ))
        {
            idx += 1;
        }
        let Some(&cmd) = tokens.get(idx) else {
            continue;
        };
        if matches!(
            cmd,
            "local" | "export" | "typeset" | "declare" | "unset" | "setopt" | "if" | "then"
                | "else" | "fi" | "for" | "while" | "do" | "done" | "case" | "esac" | "return"
                | "echo" | "printf" | "shift" | "true" | "false" | "[" | "[["
        ) {
            continue;
        }
        for &tok in &tokens[idx..] {
            let unquoted = tok.trim_matches(|c| c == '"' || c == '\'');
            if unquoted.starts_with('-')
                || unquoted == "$@"
                || unquoted == "$*"
                || unquoted.contains('=')
            {
                continue;
            }
            if unquoted.contains('/') && !unquoted.contains("://") {
                let mut h = unquoted
                    .trim_start_matches("$HOME/")
                    .trim_start_matches("${HOME}/")
                    .trim_start_matches("~/")
                    .to_string();
                if let Some(rest) = h.strip_prefix(&home_prefix) {
                    h = rest.to_string();
                }
                let segs: Vec<&str> = h.split('/').filter(|s| !s.is_empty()).collect();
                let short = if h.starts_with('/') && segs.len() > 3 {
                    segs[segs.len() - 3..].join("/")
                } else {
                    h
                };
                return Some(sanitize_display(&short, 96));
            }
        }
        if fallback.is_none() {
            fallback = Some(sanitize_display(cmd, 64));
        }
    }
    fallback
}

#[allow(clippy::too_many_arguments)]
fn create_launch_record(
    id: &str,
    protocol: Option<&str>,
    command: String,
    argv_prefix: Vec<String>,
    source: &str,
    display_target: Option<String>,
    env_overrides: BTreeMap<String, String>,
    models: Option<Vec<String>>,
    label: Option<String>,
    definition_hash: Option<&str>,
) -> ResolvedCliLaunch {
    let display = display_target.unwrap_or_else(|| {
        if argv_prefix.is_empty() {
            sanitize_display(&command, 160)
        } else {
            let mut parts = vec![command.clone()];
            parts.extend(argv_prefix.iter().cloned());
            sanitize_display(&parts.join(" "), 160)
        }
    });
    let sig = compute_launch_signature(&command, &argv_prefix, source, &env_overrides, definition_hash);
    ResolvedCliLaunch {
        id: id.to_string(),
        protocol: protocol
            .or_else(|| builtin_cli_protocol(id))
            .unwrap_or(id)
            .to_string(),
        command,
        argv_prefix,
        source: source.to_string(),
        display_target: display,
        launch_signature: sig,
        env_overrides,
        models,
        label,
    }
}

fn resolve_bot_config_launch(
    id: &str,
    cfg: &BotAgentLaunchConfig,
    fallback_label: Option<String>,
) -> Option<ResolvedCliLaunch> {
    let (command, argv_prefix) = if let Some(raw_run) = cfg.argv.as_ref().or(cfg.run.as_ref()) {
        if raw_run.is_empty() || raw_run.len() > 64 || !is_safe_non_empty_arg(&raw_run[0]) {
            return None;
        }
        if !raw_run[1..].iter().all(|a| is_safe_arg(a)) {
            return None;
        }
        (raw_run[0].trim().to_string(), raw_run[1..].to_vec())
    } else if let Some(cmd) = cfg.command.as_deref() {
        if !is_safe_non_empty_arg(cmd) {
            return None;
        }
        let extra = cfg
            .argv_prefix
            .as_ref()
            .or(cfg.args.as_ref())
            .cloned()
            .unwrap_or_default();
        if extra.len() > 63 || !extra.iter().all(|a| is_safe_arg(a)) {
            return None;
        }
        (cmd.trim().to_string(), extra)
    } else {
        return None;
    };

    let protocol = cfg
        .protocol
        .as_deref()
        .or_else(|| builtin_cli_protocol(id))?;
    if !matches!(protocol, "claude" | "codex" | "agy" | "gemini") {
        return None;
    }

    let env_overrides = match &cfg.env {
        Some(env) => parse_safe_env_overrides(env).ok()?,
        None => BTreeMap::new(),
    };

    let models = cfg.models.as_ref().and_then(|list| {
        let mut uniq = Vec::new();
        for m in list {
            let trimmed = m.trim();
            if is_safe_non_empty_arg(trimmed) && !uniq.iter().any(|x| x == trimmed) {
                uniq.push(trimmed.to_string());
            }
        }
        (!uniq.is_empty()).then_some(uniq)
    });
    let label = cfg
        .label
        .as_deref()
        .filter(|s| is_safe_non_empty_arg(s))
        .map(|s| s.trim().to_string())
        .or(fallback_label);

    Some(create_launch_record(
        id,
        Some(protocol),
        command,
        argv_prefix,
        "bot-config",
        None,
        env_overrides,
        models,
        label,
        None,
    ))
}

fn builtin_fallback_paths(id: &str, home_dir: &Path, is_main: bool) -> Vec<PathBuf> {
    if !is_main {
        return Vec::new();
    }
    match id {
        "claude-carbon" => vec![home_dir.join(".local/share/claude-carbon/outputs/claude-carbon")],
        "agy" => vec![home_dir.join(".local/bin/agy"), PathBuf::from(AGY_FALLBACK)],
        _ => Vec::new(),
    }
}

pub fn discover_herdr_agents(options: &DiscoverAgentsOptions<'_>) -> HerdrAgentDiscoveryResult {
    discover_agents(options, None)
}

pub fn resolve_worker_launch(
    agent: &str,
    isolation: WorkerIsolation,
    options: &DiscoverAgentsOptions<'_>,
) -> CoreResult<ResolvedCliLaunch> {
    let sandbox_path;
    let mut options = options.clone();
    if isolation == WorkerIsolation::Sandbox {
        sandbox_path = options.path_env.split(':')
            .filter(|p| Path::new(p).is_absolute() && is_safe_single_line(p))
            .collect::<Vec<_>>().join(":");
        options.path_env = &sandbox_path;
    }
    discover_agents(&options, Some(isolation)).launches.remove(agent).ok_or_else(|| {
        CoreError::InvalidInput(format!("Invalid Worker launch configuration for agent {agent}"))
    })
}

fn discover_agents(
    options: &DiscoverAgentsOptions<'_>,
    worker_isolation: Option<WorkerIsolation>,
) -> HerdrAgentDiscoveryResult {
    let host = worker_isolation.map_or(options.bot_id == "main", |mode| mode == WorkerIsolation::Host);
    let herdr_app_home = if worker_isolation == Some(WorkerIsolation::Sandbox) {
        None
    } else {
        options.herdr_app_home.clone()
            .or_else(|| host.then(|| options.home_dir.join(".config/herdr-app")))
    };
    let allow_shell = host && options.allow_shell_launcher;
    let shell_dir = options.zdotdir.unwrap_or(options.home_dir);
    let shell_mtime = if allow_shell {
        stat_mtime_ns(&shell_dir.join(".zshrc"))
    } else {
        None
    };
    let programs_path = herdr_app_home.as_ref().map(|p| p.join("programs.json"));
    let shared_path = herdr_app_home.as_ref().map(|p| p.join("shared.json"));

    let now = Instant::now();
    let bot_agents_hash = sha256_hex(
        &serde_json::to_vec(options.bot_agents).expect("serializable Bot agent configuration"),
    );
    let cache_key = format!(
        "{}\0{worker_isolation:?}\0{:?}\0{}\0{}\0{}\0{:?}\0{:?}\0{:?}\0{:?}\0{:?}\0{}",
        options.bot_id,
        herdr_app_home,
        options.home_dir.display(),
        options.path_env,
        allow_shell,
        options.zdotdir,
        options.shell_probe_timeout,
        shell_mtime,
        programs_path.as_deref().and_then(stat_mtime_ns),
        shared_path.as_deref().and_then(stat_mtime_ns),
        bot_agents_hash,
    );
    if !options.disable_cache
        && let Ok(guard) = discovery_cache().lock()
        && let Some(cached) = guard.get(&cache_key)
        && cached.expires_at > now
    {
        return cached.result.clone();
    }

    let programs_raw = programs_path.as_deref().and_then(read_safe_json_file);
    let shared_raw = shared_path.as_deref().and_then(read_safe_json_file);
    let programs_map = parse_programs_json(programs_raw.as_ref());
    let menu_meta = parse_shared_menu_agents(shared_raw.as_ref());

    let (shell_expiry, shell_probe) = if allow_shell {
        let timeout = if options.shell_probe_timeout.is_zero() {
            DEFAULT_SHELL_PROBE_TIMEOUT
        } else {
            options.shell_probe_timeout
        };
        let (exp, res) = resolve_shell_probe(
            options.home_dir,
            shell_dir,
            options.path_env,
            shell_mtime,
            timeout,
            options.disable_cache,
        );
        (Some(exp), res)
    } else {
        (None, HashMap::new())
    };

    let mut launches = HashMap::new();
    for &id in BUILTIN_CLI_AGENT_IDS {
        let menu = menu_meta.get(id);
        let menu_label = menu.map(|m| m.name.clone());
        let herdr_launch = |run: &[String], source: &str, label| {
            let (command, args) = if worker_isolation == Some(WorkerIsolation::Host)
                && allow_shell && !run[0].contains('/')
            {
                let mut args = vec!["-lic".into(), "\"$@\"".into(), "--".into()];
                args.extend_from_slice(run);
                ("/bin/zsh".to_string(), args)
            } else {
                (run[0].clone(), run[1..].to_vec())
            };
            create_launch_record(id, None, command, args, source, None,
                BTreeMap::new(), None, label, None)
        };

        // 1. Explicit bot.toml [agents.<id>] — misconfigured entries never silently fall back.
        if let Some(cfg) = options.bot_agents.get(id) {
            if let Some(launch) = resolve_bot_config_launch(id, cfg, menu_label) {
                launches.insert(id.to_string(), launch);
            }
            continue;
        }

        // 2. ~/.config/herdr-app/programs.json (supports alias antigravity -> agy).
        let direct = programs_map.get(id);
        let alias = (id == "agy")
            .then(|| programs_map.get("antigravity"))
            .flatten();
        let chosen_prog = if direct.is_some_and(|p| p.has_run_field) {
            direct
        } else if alias.is_some_and(|p| p.has_run_field) {
            alias
        } else {
            direct.or(alias)
        };
        if let Some(prog) = chosen_prog
            && prog.has_run_field
        {
            if let Some(ref run) = prog.run {
                let label = if prog.name.is_empty() {
                    menu_label
                } else {
                    Some(prog.name.clone())
                };
                launches.insert(
                    id.to_string(),
                    herdr_launch(run, "herdr-program", label),
                );
            }
            continue;
        }

        if worker_isolation == Some(WorkerIsolation::Host)
            && let Some(menu) = menu.filter(|menu| menu.installed && !menu.run.is_empty())
        {
            launches.insert(id.to_string(), herdr_launch(&menu.run, "herdr-menu", menu_label));
            continue;
        }

        // 3. Login shell function.
        if allow_shell
            && let Some(info) = shell_probe.get(id)
            && info.kind == "function"
            && let Some(script) = shell_function_script(id)
        {
            let hint = info
                .definition
                .as_deref()
                .and_then(|d| extract_function_target_hint(d, options.home_dir));
            let def_hash = info
                .definition
                .as_deref()
                .map(|d| sha256_hex(d.as_bytes())[..16].to_string());
            let display_target = match hint {
                Some(h) => format!("zsh function ({h})"),
                None => "zsh function".to_string(),
            };
            launches.insert(
                id.to_string(),
                create_launch_record(
                    id,
                    None,
                    "/bin/zsh".to_string(),
                    vec!["-lic".to_string(), script.to_string(), "--".to_string()],
                    "shell-function",
                    Some(display_target),
                    BTreeMap::new(),
                    None,
                    menu_label,
                    def_hash.as_deref(),
                ),
            );
            continue;
        }

        // 4. PATH executable.
        if let Some(found) = find_executable_in_path(id, options.path_env) {
            launches.insert(
                id.to_string(),
                create_launch_record(
                    id,
                    None,
                    found,
                    Vec::new(),
                    "path",
                    None,
                    BTreeMap::new(),
                    None,
                    menu_label,
                    None,
                ),
            );
            continue;
        }

        // 5. Built-in fallbacks (main only).
        for candidate in builtin_fallback_paths(id, options.home_dir, host) {
            if is_executable_regular_file(&candidate) {
                launches.insert(
                    id.to_string(),
                    create_launch_record(
                        id,
                        None,
                        candidate.to_string_lossy().into_owned(),
                        Vec::new(),
                        "fallback",
                        None,
                        BTreeMap::new(),
                        None,
                        menu_label.clone(),
                        None,
                    ),
                );
                break;
            }
        }
        if worker_isolation.is_some() && !launches.contains_key(id) {
            // Core's terminal can have PATH entries that the daemon did not inherit.
            launches.insert(id.to_string(), create_launch_record(id, None, id.to_string(),
                Vec::new(), "fallback", None, BTreeMap::new(), None, menu_label, None));
        }
    }

    let mut herdr_extras = Vec::new();
    let mut seen_extras = HashSet::new();
    for (key, meta) in &menu_meta {
        if is_builtin_cli_agent_id(key) || !meta.installed {
            continue;
        }
        let run = if !meta.run.is_empty() {
            meta.run.clone()
        } else {
            programs_map
                .get(key)
                .and_then(|p| p.run.clone())
                .unwrap_or_default()
        };
        herdr_extras.push(HerdrExternalAgent {
            key: key.clone(),
            name: meta.name.clone(),
            installed: true,
            run,
            source: "herdr-menu".to_string(),
        });
        seen_extras.insert(key.clone());
    }
    for (raw_key, prog) in &programs_map {
        let key = canonical_agent_key(raw_key);
        if is_builtin_cli_agent_id(&key)
            || key == "herdr-bot"
            || seen_extras.contains(&key)
            || menu_meta.get(&key).is_some_and(|m| !m.installed)
        {
            continue;
        }
        if let Some(ref run) = prog.run {
            herdr_extras.push(HerdrExternalAgent {
                key: key.clone(),
                name: prog.name.clone(),
                installed: true,
                run: run.clone(),
                source: "herdr-program".to_string(),
            });
            seen_extras.insert(key);
        }
    }

    let result = HerdrAgentDiscoveryResult {
        launches,
        herdr_extras,
        menu_meta,
    };

    if !options.disable_cache
        && let Ok(mut guard) = discovery_cache().lock()
    {
        if guard.len() >= MAX_CACHE_ENTRIES && !guard.contains_key(&cache_key) {
            guard.clear();
        }
        let exp = match shell_expiry {
            Some(se) => (now + DEFAULT_DISCOVERY_TTL).min(se),
            None => now + DEFAULT_DISCOVERY_TTL,
        };
        guard.insert(
            cache_key,
            DiscoveryCacheEntry {
                expires_at: exp,
                result: result.clone(),
            },
        );
    }

    result
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::*;

    #[test]
    fn launch_signature_and_discovery_cache_include_environment_values() {
        let argv = vec!["--标记".to_string(), "with space".to_string()];
        let env = BTreeMap::from([
            ("HTTPS_PROXY".to_string(), "http://localhost:7897".to_string()),
            ("NO_PROXY".to_string(), "localhost,测试".to_string()),
        ]);
        assert_eq!(
            compute_launch_signature("/fixture/codex", &argv, "bot-config", &env, Some("abc")),
            "dc36e234af2e0851"
        );

        let mut original = BTreeMap::from([(
            "codex".to_string(),
            BotAgentLaunchConfig {
                command: Some("/fixture/codex".into()),
                args: Some(argv),
                env: Some(env),
                ..Default::default()
            },
        )]);
        let options = DiscoverAgentsOptions {
            bot_id: "review",
            home_dir: Path::new("/fixture/home"),
            herdr_app_home: None,
            path_env: "",
            zdotdir: None,
            bot_agents: &original,
            allow_shell_launcher: false,
            shell_probe_timeout: Duration::from_millis(200),
            disable_cache: false,
        };
        let first = discover_herdr_agents(&options);
        original
            .get_mut("codex")
            .unwrap()
            .env
            .as_mut()
            .unwrap()
            .insert("HTTPS_PROXY".into(), "http://localhost:7898".into());
        let updated = discover_herdr_agents(&DiscoverAgentsOptions {
            bot_agents: &original,
            bot_id: "review",
            home_dir: Path::new("/fixture/home"),
            herdr_app_home: None,
            path_env: "",
            zdotdir: None,
            allow_shell_launcher: false,
            shell_probe_timeout: Duration::from_millis(200),
            disable_cache: false,
        });
        assert_ne!(first.launches["codex"].launch_signature, updated.launches["codex"].launch_signature);
        assert_eq!(updated.launches["codex"].env_overrides["HTTPS_PROXY"], "http://localhost:7898");
    }

    #[test]
    fn parses_shell_probe_and_discovers_bot_config_and_programs_alias() {
        let sample = "\
noise
__HERDR_WHENCE_BEGIN__
claude: command
codex: function
__HERDR_FN_START__ codex
codex () {
  node ~/.local/bin/my-codex.js \"$@\"
}
__HERDR_FN_END__
__HERDR_WHENCE_END__
";
        let probed = parse_shell_probe_output(sample);
        assert_eq!(probed.get("claude").map(|c| c.kind.as_str()), Some("command"));
        assert_eq!(probed.get("codex").map(|c| c.kind.as_str()), Some("function"));
        assert!(
            probed
                .get("codex")
                .and_then(|c| c.definition.as_deref())
                .unwrap()
                .contains("my-codex.js")
        );

        let dir = std::env::temp_dir().join(format!("herdr-core-agents-{}", Uuid::new_v4()));
        let app_home = dir.join("herdr-app");
        fs::create_dir_all(&app_home).unwrap();
        fs::write(
            app_home.join("programs.json"),
            r#"{"programs":{"agy":{"run":null},"antigravity":{"name":"AGY Custom","run":["/usr/local/bin/agy","--flag"]}}}"#,
        )
        .unwrap();

        let mut bot_agents = BTreeMap::new();
        bot_agents.insert(
            "codex".to_string(),
            BotAgentLaunchConfig {
                argv: Some(vec!["/custom/codex".into(), "--profile".into(), "fast".into()]),
                ..Default::default()
            },
        );

        let res = discover_herdr_agents(&DiscoverAgentsOptions {
            bot_id: "main",
            home_dir: &dir,
            herdr_app_home: Some(app_home),
            path_env: "",
            zdotdir: None,
            bot_agents: &bot_agents,
            allow_shell_launcher: false,
            shell_probe_timeout: Duration::from_millis(200),
            disable_cache: true,
        });
        assert_eq!(res.launches.get("codex").map(|l| l.source.as_str()), Some("bot-config"));
        assert_eq!(res.launches.get("codex").map(|l| l.command.as_str()), Some("/custom/codex"));
        assert_eq!(res.launches.get("agy").map(|l| l.source.as_str()), Some("herdr-program"));
        assert_eq!(res.launches.get("agy").map(|l| l.command.as_str()), Some("/usr/local/bin/agy"));
        assert_eq!(res.launches.get("agy").and_then(|l| l.label.as_deref()), Some("AGY Custom"));
        let _ = fs::remove_dir_all(&dir);
    }
}
