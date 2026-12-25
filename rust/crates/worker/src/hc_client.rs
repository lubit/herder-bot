use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

pub type HcFuture<'a, T> = BoxFuture<'a, Result<T, HcError>>;

#[derive(Debug, thiserror::Error)]
pub enum HcError {
    #[error("Invalid Herdr terminal address or arguments")]
    InvalidArgument,
    #[error("hc {command} did not confirm the request ({kind})")]
    Command { command: &'static str, kind: String },
    #[error("hc {0} timed out")]
    Timeout(&'static str),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("Invalid Herdr response")]
    InvalidResponse,
}

impl HcError {
    pub fn is_missing(&self) -> bool {
        matches!(self, Self::Command { kind, .. } if kind == "not_found")
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct TerminalForeground {
    pub name: String,
    pub pid: Option<u32>,
    #[serde(default)]
    pub argv: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum TerminalStatus {
    State(String),
    Detail { state: Option<String>, app: Option<String> },
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct HcTerminal {
    pub address: String,
    pub name: Option<String>,
    pub cwd: Option<String>,
    pub labels: Option<BTreeMap<String, String>>,
    pub status: Option<TerminalStatus>,
    pub foreground: Option<TerminalForeground>,
    pub identity: Option<String>,
    pub instance_id: Option<String>,
    pub native_session_id: Option<String>,
    pub state: Option<String>,
    pub created_ms: Option<u64>,
    pub status_ms: Option<u64>,
    pub exit_code: Option<i32>,
}

impl HcTerminal {
    pub fn label(&self, key: &str) -> Option<&str> {
        self.labels.as_ref()?.get(key).map(String::as_str)
    }

    pub fn status_state(&self) -> Option<&str> {
        match self.status.as_ref()? {
            TerminalStatus::State(state) => Some(state),
            TerminalStatus::Detail { state, .. } => state.as_deref(),
        }
    }

    pub fn app(&self) -> Option<&str> {
        match self.status.as_ref()? {
            TerminalStatus::Detail { app, .. } => app.as_deref(),
            TerminalStatus::State(_) => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HcCoreSession {
    pub host_id: String,
    pub core_session_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TerminalRunRequest {
    pub name: String,
    pub cwd: String,
    pub argv: Vec<String>,
    pub labels: BTreeMap<String, String>,
    pub env: BTreeMap<String, String>,
}

impl TerminalRunRequest {
    pub fn cli_args(&self) -> Vec<String> {
        let mut args = vec!["--bg".into(), "--no-parent".into(), "--no-notify".into(),
            "--name".into(), self.name.clone(), "--cwd".into(), self.cwd.clone()];
        for (key, value) in &self.labels {
            args.extend(["--label".into(), format!("{key}={value}")]);
        }
        args.push("--".into());
        args.extend(self.argv.iter().cloned());
        args
    }
}

/// Mutating commands submit the request when called; awaiting the future collects its result.
/// This lets the dispatcher issue a command inside the final SQLite authorization transaction.
pub trait HcClient: Send + Sync {
    fn ls(&self) -> HcFuture<'_, Vec<HcTerminal>>;
    fn get(&self, terminal: &str) -> HcFuture<'_, HcTerminal>;
    fn core_session(&self) -> HcFuture<'_, HcCoreSession>;
    fn run_terminal(&self, args: &[String]) -> HcFuture<'_, HcTerminal>;
    fn connect_terminal_run(&self, request: &TerminalRunRequest) -> HcFuture<'_, HcTerminal>;
    fn send(&self, terminal: &str, message: &str) -> HcFuture<'_, ()>;
    fn kill(&self, terminal: &str) -> HcFuture<'_, ()>;
    fn rm(&self, terminal: &str) -> HcFuture<'_, ()>;

    fn send_if_idle(&self, terminal: &str, message: &str) -> HcFuture<'_, ()> {
        self.send(terminal, message)
    }

    fn label(&self, _terminal: &str, _labels: &[String]) -> HcFuture<'_, ()> {
        Box::pin(async { Err(HcError::InvalidArgument) })
    }
}

#[derive(Debug, Clone)]
pub struct CliHcClient {
    binary: PathBuf,
    timeout: Duration,
}

impl Default for CliHcClient {
    fn default() -> Self {
        Self::new(std::env::var_os("HOME").map(PathBuf::from)
            .map_or_else(|| PathBuf::from("hc"), |home| home.join(".local/bin/hc")))
    }
}

impl CliHcClient {
    pub fn new(binary: impl Into<PathBuf>) -> Self {
        Self { binary: binary.into(), timeout: Duration::from_secs(25) }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.binary);
        command.kill_on_drop(true);
        command
    }

    fn execute(&self, command: &'static str, args: &[&str]) -> HcFuture<'_, Vec<u8>> {
        if args.iter().any(|arg| arg.contains('\0')) {
            return Box::pin(async { Err(HcError::InvalidArgument) });
        }
        let spawned = self.command().arg(command).args(args).stdin(Stdio::null())
            .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
        Box::pin(async move {
            let output = tokio::time::timeout(self.timeout, spawned?.wait_with_output()).await
                .map_err(|_| HcError::Timeout(command))??;
            if !output.status.success() {
                let kind = [&output.stderr, &output.stdout].iter().find_map(|data| {
                    let value = serde_json::from_slice::<Value>(data).ok()?;
                    error_kind(&value)
                }).unwrap_or_else(|| "command_failed".into());
                return Err(HcError::Command { command, kind });
            }
            Ok(output.stdout)
        })
    }

    fn terminal_command(&self, command: &'static str, flags: &[&str], terminal: &str, tail: &[&str]) -> HcFuture<'_, ()> {
        if !valid_address(terminal) {
            return Box::pin(async { Err(HcError::InvalidArgument) });
        }
        let args = [flags, &["--", terminal], tail].concat();
        let pending = self.execute(command, &args);
        Box::pin(async move { pending.await.map(|_| ()) })
    }
}

fn error_kind(value: &Value) -> Option<String> {
    let kind = value.get("error")?.get("kind")?.as_str()?;
    (kind.len() <= 64 && kind.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')).then(|| kind.to_owned())
}

fn valid_address(address: &str) -> bool {
    !address.is_empty() && address.encode_utf16().count() <= 512 && !address.starts_with('-')
        && !address.bytes().any(|b| b < 32 || b == 127)
}

fn parse_json<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T, HcError> {
    serde_json::from_slice(bytes).map_err(|_| HcError::InvalidResponse)
}

fn checked_terminal(terminal: HcTerminal) -> Result<HcTerminal, HcError> {
    let ids = [&terminal.name, &terminal.instance_id, &terminal.native_session_id];
    if !valid_address(&terminal.address) || ids.into_iter().flatten().any(|id| !valid_address(id)) {
        return Err(HcError::InvalidResponse);
    }
    Ok(terminal)
}

impl HcClient for CliHcClient {
    fn ls(&self) -> HcFuture<'_, Vec<HcTerminal>> {
        #[derive(Deserialize)]
        struct TerminalList { terminals: Vec<HcTerminal> }
        let pending = self.execute("ls", &["--json"]);
        Box::pin(async move { parse_json::<TerminalList>(&pending.await?)?.terminals
            .into_iter().map(checked_terminal).collect() })
    }

    fn get(&self, terminal: &str) -> HcFuture<'_, HcTerminal> {
        if !valid_address(terminal) {
            return Box::pin(async { Err(HcError::InvalidArgument) });
        }
        let pending = self.execute("get", &[terminal, "--json"]);
        Box::pin(async move { checked_terminal(parse_json(&pending.await?)?) })
    }

    fn core_session(&self) -> HcFuture<'_, HcCoreSession> {
        #[derive(Deserialize)]
        struct Core { id: String }
        #[derive(Deserialize)]
        struct Status { core: Core, pid: u64, core_session_id: Option<String> }
        let pending = self.execute("server", &["status", "--json"]);
        Box::pin(async move {
            let status: Status = parse_json(&pending.await?)?;
            let core_session_id = status.core_session_id.unwrap_or_else(|| status.pid.to_string());
            if status.pid == 0 || !valid_address(&status.core.id) || !valid_address(&core_session_id) {
                return Err(HcError::InvalidResponse);
            }
            Ok(HcCoreSession { host_id: status.core.id, core_session_id })
        })
    }

    fn run_terminal(&self, args: &[String]) -> HcFuture<'_, HcTerminal> {
        let args: Vec<_> = std::iter::once("--json").chain(args.iter().map(String::as_str)).collect();
        let pending = self.execute("run", &args);
        Box::pin(async move {
            let terminal = checked_terminal(parse_json(&pending.await?)?)?;
            if terminal.labels.is_none() || terminal.created_ms.is_none() {
                self.get(&terminal.address).await
            } else {
                Ok(terminal)
            }
        })
    }

    fn connect_terminal_run(&self, request: &TerminalRunRequest) -> HcFuture<'_, HcTerminal> {
        let line = json!({"jsonrpc": "2.0", "id": 1, "method": "terminal.run", "params": {
            "name": request.name, "cwd": request.cwd, "argv": request.argv, "labels": request.labels,
            "env": request.env, "no_parent": true, "no_notify": true, "wait": false,
        }}).to_string() + "\n";
        let child = self.command().arg("connect").stdin(Stdio::piped())
            .stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
        Box::pin(async move {
            let mut child = child?;
            let address = tokio::time::timeout(self.timeout, async {
                let stdin = child.stdin.as_mut().ok_or(HcError::InvalidResponse)?;
                stdin.write_all(line.as_bytes()).await?;
                stdin.flush().await?;
                let stdout = child.stdout.take().ok_or(HcError::InvalidResponse)?;
                let mut lines = BufReader::new(stdout).lines();
                while let Some(line) = lines.next_line().await? {
                    let response: Value = parse_json(line.as_bytes())?;
                    if response.get("id").and_then(Value::as_u64) != Some(1) { continue; }
                    if response.get("error").is_some() {
                        return Err(HcError::Command { command: "connect", kind: error_kind(&response)
                            .unwrap_or_else(|| "rpc_failed".into()) });
                    }
                    let address = response.pointer("/result/address").and_then(Value::as_str)
                        .filter(|a| valid_address(a)).ok_or(HcError::InvalidResponse)?;
                    return Ok(address.to_owned());
                }
                Err(HcError::InvalidResponse)
            }).await.map_err(|_| HcError::Timeout("connect"))?;
            let _ = child.kill().await;
            self.get(&address?).await
        })
    }

    fn send(&self, terminal: &str, message: &str) -> HcFuture<'_, ()> {
        self.terminal_command("send", &[], terminal, &[message])
    }

    fn send_if_idle(&self, terminal: &str, message: &str) -> HcFuture<'_, ()> {
        self.terminal_command("send", &["--if", "idle"], terminal, &[message])
    }

    fn kill(&self, terminal: &str) -> HcFuture<'_, ()> {
        self.terminal_command("kill", &[], terminal, &[])
    }

    fn rm(&self, terminal: &str) -> HcFuture<'_, ()> {
        self.terminal_command("rm", &[], terminal, &[])
    }

    fn label(&self, terminal: &str, labels: &[String]) -> HcFuture<'_, ()> {
        let valid = |label: &str| label.split_once('=').is_some_and(|(key, _)| {
            !key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        });
        if labels.is_empty() || labels.iter().any(|label| !valid(label)) {
            return Box::pin(async { Err(HcError::InvalidArgument) });
        }
        self.terminal_command("label", &[], terminal, &labels.iter().map(String::as_str).collect::<Vec<_>>())
    }
}
