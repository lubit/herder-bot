use std::os::unix::process::ExitStatusExt;
use std::process::{Command, Stdio};

use crate::daemon_cmd::is_spawn_not_found;
use crate::flags::{binary_candidates, parse_flags};

const FORWARDED_FLAGS: &[&str] = &[
    "chat",
    "repo",
    "cwd",
    "provider",
    "model",
    "state-dir",
    "config-dir",
];

pub fn run_tui_command(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flags(args);
    let mut forwarded = Vec::new();
    for key in FORWARDED_FLAGS {
        if let Some(value) = parsed.first(key) {
            forwarded.push(format!("--{key}={value}"));
        }
    }

    let candidates = binary_candidates("HERDR_BOT_TUI_BIN", "hc-bot-tui");
    let mut last_err: Option<String> = None;

    for binary in candidates {
        let mut cmd = Command::new(&binary);
        cmd.args(&forwarded)
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        if let Some(state_dir) = parsed.first("state-dir") {
            cmd.env("HERDR_BOT_STATE_DIR", state_dir);
        }
        if let Some(config_dir) = parsed.first("config-dir") {
            cmd.env("HERDR_BOT_CONFIG_DIR", config_dir);
        }
        match cmd.status() {
            Ok(status) => {
                if let Some(code) = status.code() {
                    return Ok(code);
                }
                if let Some(sig) = status.signal() {
                    return Ok(128 + sig);
                }
                return Ok(1);
            }
            Err(err) if is_spawn_not_found(&err) => {
                last_err = Some(format!("{}: {err}", binary.display()));
                continue;
            }
            Err(err) => {
                return Err(format!("Failed to launch {}: {err}", binary.display()));
            }
        }
    }

    Err(format!(
        "hc-bot-tui binary not found (set HERDR_BOT_TUI_BIN or install hc-bot-tui alongside hc-bot){}",
        last_err
            .map(|d| format!(": {d}"))
            .unwrap_or_default()
    ))
}
