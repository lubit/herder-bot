use std::fmt;
use std::path::Path;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::hc_client::{HcClient, HcCoreSession, HcError, HcTerminal};

pub const ATTEMPT_LABEL: &str = "bot_attempt";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkerAgent {
    Claude,
    ClaudeCarbon,
    #[default]
    Codex,
    Agy,
}

impl WorkerAgent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::ClaudeCarbon => "claude-carbon",
            Self::Codex => "codex",
            Self::Agy => "agy",
        }
    }

    fn app_names(self) -> &'static [&'static str] {
        match self {
            Self::Claude | Self::ClaudeCarbon => &["claude", "claude-carbon", "claude-code", "claude code", "claude.exe"],
            Self::Codex => &["codex", "codex-cli", "codex.exe"],
            Self::Agy => &["agy", "antigravity", "antigravity-cli"],
        }
    }
}

impl fmt::Display for WorkerAgent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(self.as_str()) }
}

impl FromStr for WorkerAgent {
    type Err = crate::WorkerError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw {
            "claude" => Ok(Self::Claude),
            "claude-carbon" => Ok(Self::ClaudeCarbon),
            "codex" => Ok(Self::Codex),
            "agy" => Ok(Self::Agy),
            _ => Err(crate::WorkerError::InvalidInput("Unsupported Worker agent")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalFingerprint {
    pub host_id: String,
    pub core_session_id: String,
    pub terminal_id: String,
    pub instance_id: String,
    pub native_session_id: Option<String>,
    pub created_ms: u64,
    pub expected_app: WorkerAgent,
    pub identity: String,
    pub terminal_name: String,
    pub attempt_id: String,
    /// Older TS bindings predate these two fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardPhase { Live, Starting, ReapFinished }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mismatch {
    HostChanged,
    CoreSessionChanged,
    TerminalChanged,
    CreatedMsChanged,
    IdentityChanged,
    InstanceChanged,
    NativeSessionChanged,
    PidChanged,
    TerminalNotLive,
    TerminalMissing,
    ShellForeground,
    AppChanged,
    AppUnconfirmed,
    Starting,
}

impl Mismatch {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::HostChanged => "host_changed",
            Self::CoreSessionChanged => "core_session_changed",
            Self::TerminalChanged => "terminal_changed",
            Self::CreatedMsChanged => "created_ms_changed",
            Self::IdentityChanged => "identity_changed",
            Self::InstanceChanged => "instance_changed",
            Self::NativeSessionChanged => "native_session_changed",
            Self::PidChanged => "pid_changed",
            Self::TerminalNotLive => "terminal_not_live",
            Self::TerminalMissing => "terminal_missing",
            Self::ShellForeground => "shell_foreground",
            Self::AppChanged => "app_changed",
            Self::AppUnconfirmed => "app_unconfirmed",
            Self::Starting => "starting",
        }
    }
}

#[derive(Debug)]
#[allow(clippy::large_enum_variant)]
pub enum GuardResult { Ok(HcTerminal), StaleSession(Mismatch), Unavailable }

pub fn terminal_name(attempt_id: Uuid) -> String {
    format!("bot-{}", &attempt_id.simple().to_string()[..28])
}

fn program_name(value: &str) -> String {
    value.trim().rsplit('/').next().unwrap_or_default().trim_start_matches('-').to_ascii_lowercase()
}

fn is_shell(name: &str) -> bool {
    matches!(name, "zsh" | "bash" | "sh" | "fish" | "dash" | "ksh" | "csh" | "tcsh" | "nu")
}

fn is_python(name: &str) -> bool {
    let Some(version) = name.strip_prefix("python") else { return false; };
    let digits = |v: &str| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit());
    version.is_empty() || digits(version) || version.split_once('.').is_some_and(|(major, minor)| digits(major) && digits(minor))
}

fn is_wrapper(agent: WorkerAgent, name: &str, argv: &[String]) -> bool {
    let python = is_python(name);
    if !(python || is_shell(name)) || argv.first().is_none_or(|argv0| program_name(argv0) != name) {
        return false;
    }
    let mut args = argv.iter().skip(1);
    let script = if python {
        args.find(|arg| !arg.strip_prefix('-').is_some_and(|flags| {
            !flags.is_empty() && flags.bytes().all(|b| b"BEIOPqsu".contains(&b))
        }))
    } else {
        args.next()
    };
    let Some(script) = script.filter(|arg| Path::new(arg).is_absolute()) else { return false; };
    let script = program_name(script);
    match agent {
        WorkerAgent::Codex => python && script == "codex.py",
        WorkerAgent::Claude | WorkerAgent::ClaudeCarbon => script == "claude-carbon",
        WorkerAgent::Agy => agent.app_names().contains(&script.as_str()),
    }
}

pub fn agent_mismatch(agent: WorkerAgent, terminal: &HcTerminal, phase: GuardPhase) -> Option<Mismatch> {
    if terminal.state.as_deref() != Some("live") { return Some(Mismatch::TerminalNotLive); }
    let starting = phase == GuardPhase::Starting;
    if starting && terminal.status_state() == Some("blocked") { return Some(Mismatch::Starting); }
    let foreground = terminal.foreground.as_ref();
    let name = program_name(foreground.map_or("", |item| item.name.as_str()));
    let wrapper = foreground.is_some_and(|fg| is_wrapper(agent, &name, &fg.argv));
    if is_shell(&name) && !wrapper {
        return Some(if starting { Mismatch::Starting } else { Mismatch::ShellForeground });
    }
    let app = terminal.app().filter(|app| !app.is_empty());
    if app.is_some_and(|app| !agent.app_names().contains(&program_name(app).as_str())) {
        return Some(Mismatch::AppChanged);
    }
    let foreground_ready = agent.app_names().contains(&name.as_str()) && !(starting && agent == WorkerAgent::Agy);
    if !name.is_empty() && !matches!(name.as_str(), "bun" | "hc-bot-wrap" | "hc-bot-wrap.ts")
        && (app.is_some() || foreground_ready || (!starting && wrapper)) {
        return None;
    }
    Some(if starting { Mismatch::Starting } else { Mismatch::AppUnconfirmed })
}

pub fn bind_terminal_instance(
    core: &HcCoreSession, terminal: &HcTerminal, attempt_id: Uuid, agent: WorkerAgent,
) -> Result<TerminalFingerprint, HcError> {
    let name = terminal_name(attempt_id);
    let id = attempt_id.to_string();
    if terminal.name.as_deref() != Some(&name) || terminal.label(ATTEMPT_LABEL) != Some(&id)
        || !terminal.address.strip_prefix('t').is_some_and(|address| {
            !address.is_empty() && address.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        }) {
        return Err(HcError::InvalidResponse);
    }
    Ok(TerminalFingerprint {
        host_id: core.host_id.clone(), core_session_id: core.core_session_id.clone(),
        terminal_id: terminal.address.clone(), instance_id: terminal.instance_id.clone().unwrap_or_else(|| id.clone()),
        native_session_id: terminal.native_session_id.clone(), created_ms: terminal.created_ms.ok_or(HcError::InvalidResponse)?,
        expected_app: agent, identity: terminal.identity.clone().ok_or(HcError::InvalidResponse)?,
        terminal_name: name, attempt_id: id, attempt_identity: None, pid: None,
    })
}

pub fn fingerprint_mismatch(binding: &TerminalFingerprint, terminal: &HcTerminal) -> Option<Mismatch> {
    if terminal.address != binding.terminal_id || terminal.name.as_deref() != Some(&binding.terminal_name) {
        return Some(Mismatch::TerminalChanged);
    }
    if terminal.created_ms != Some(binding.created_ms) { return Some(Mismatch::CreatedMsChanged); }
    if terminal.identity.as_deref() != Some(&binding.identity) { return Some(Mismatch::IdentityChanged); }
    if terminal.label(ATTEMPT_LABEL) != Some(&binding.attempt_id)
        || terminal.instance_id.as_deref().unwrap_or(&binding.attempt_id) != binding.instance_id {
        return Some(Mismatch::InstanceChanged);
    }
    if terminal.native_session_id != binding.native_session_id { return Some(Mismatch::NativeSessionChanged); }
    None
}

pub(crate) fn core_mismatch(binding: &TerminalFingerprint, core: &HcCoreSession) -> Option<Mismatch> {
    if binding.host_id != core.host_id { return Some(Mismatch::HostChanged); }
    if binding.core_session_id != core.core_session_id { return Some(Mismatch::CoreSessionChanged); }
    None
}

pub async fn inspect_terminal_instance(hc: &dyn HcClient, binding: &TerminalFingerprint, phase: GuardPhase) -> GuardResult {
    let before = match hc.core_session().await {
        Ok(core) => core,
        Err(_) => return GuardResult::Unavailable,
    };
    if let Some(reason) = core_mismatch(binding, &before) { return GuardResult::StaleSession(reason); }
    let terminal = hc.get(&binding.terminal_id).await;
    let after = match hc.core_session().await {
        Ok(core) => core,
        Err(_) => return GuardResult::Unavailable,
    };
    if let Some(reason) = core_mismatch(binding, &after) { return GuardResult::StaleSession(reason); }
    let terminal = match terminal {
        Ok(terminal) => terminal,
        Err(err) if err.is_missing() => return GuardResult::StaleSession(Mismatch::TerminalMissing),
        Err(_) => return GuardResult::Unavailable,
    };
    if let Some(reason) = fingerprint_mismatch(binding, &terminal) { return GuardResult::StaleSession(reason); }
    if phase == GuardPhase::ReapFinished {
        return if terminal.state.as_deref() == Some("finished") { GuardResult::Ok(terminal) } else { GuardResult::Unavailable };
    }
    if let Some(reason) = agent_mismatch(binding.expected_app, &terminal, phase) {
        return if reason == Mismatch::Starting { GuardResult::Unavailable } else { GuardResult::StaleSession(reason) };
    }
    if binding.pid.is_some_and(|pid| terminal.foreground.as_ref().and_then(|fg| fg.pid) != Some(pid)) {
        return GuardResult::StaleSession(Mismatch::PidChanged);
    }
    GuardResult::Ok(terminal)
}
