use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use herdr_bot_core::ensure_private_directory;
use herdr_bot_protocol::{
    DaemonClient, default_config_dir, default_state_dir, detect_live_endpoint, read_endpoint_file,
};
use serde_json::json;

use crate::flags::{binary_candidates, is_process_alive, parse_flags, write_json};

fn read_pid_file(state_dir: &Path) -> Option<u32> {
    let raw = fs::read_to_string(state_dir.join("botd.pid")).ok()?;
    let pid: u32 = raw.trim().parse().ok()?;
    (pid > 0).then_some(pid)
}

fn find_daemon_binary() -> Result<PathBuf, String> {
    for candidate in binary_candidates("HERDR_BOT_DAEMON_BIN", "herdr-botd") {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err("herdr-botd binary not found (set HERDR_BOT_DAEMON_BIN or install herdr-botd alongside hc-bot)".into())
}

fn cleanup_state_files(state_dir: &Path) {
    for name in ["botd.pid", "endpoint.json", "botd.sock"] {
        let _ = fs::remove_file(state_dir.join(name));
    }
}

fn daemon_dirs(args: &[String]) -> (PathBuf, PathBuf) {
    let parsed = parse_flags(args);
    let state_dir = parsed
        .first("state-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_state_dir);
    let config_dir = parsed
        .first("config-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_config_dir);
    (state_dir, config_dir)
}

pub async fn run_daemon_command(args: &[String]) -> Result<i32, String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err("Usage: hc-bot daemon <run|start|stop|status>".into());
    };
    let rest = &args[1..];
    match sub {
        "run" => run_foreground(rest),
        "start" => start_background(rest).await,
        "stop" => stop_daemon(rest).await,
        "status" => status_daemon(rest).await,
        _ => Err("Usage: hc-bot daemon <run|start|stop|status>".into()),
    }
}

fn run_foreground(args: &[String]) -> Result<i32, String> {
    let binary = find_daemon_binary()?;
    let (state_dir, config_dir) = daemon_dirs(args);
    let status = Command::new(&binary)
        .arg("--state-dir")
        .arg(&state_dir)
        .arg("--config-dir")
        .arg(&config_dir)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .map_err(|e| format!("Failed to start {}: {e}", binary.display()))?;
    if let Some(code) = status.code() {
        Ok(code)
    } else if let Some(sig) = status.signal() {
        Ok(128 + sig)
    } else {
        Ok(1)
    }
}

async fn start_background(args: &[String]) -> Result<i32, String> {
    let (state_dir, config_dir) = daemon_dirs(args);
    ensure_private_directory(&state_dir).map_err(|e| e.to_string())?;

    if let Some(ep) = detect_live_endpoint(&state_dir).await {
        write_json(&json!({
            "ok": true,
            "pid": ep.pid,
            "port": ep.port,
            "endpoint_path": state_dir.join("endpoint.json"),
        }));
        return Ok(0);
    }

    let binary = find_daemon_binary()?;
    let log_path = state_dir.join("botd.log");
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("Failed to open {}: {e}", log_path.display()))?;
    let err_file = log_file
        .try_clone()
        .map_err(|e| format!("Failed to clone log fd: {e}"))?;

    let mut cmd = Command::new(&binary);
    cmd.arg("--state-dir")
        .arg(&state_dir)
        .arg("--config-dir")
        .arg(&config_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(err_file));

    // Detach into its own session so the daemon survives parent terminal exit.
    // SAFETY: `setsid()` is async-signal-safe and called in the forked child before exec.
    unsafe {
        use std::os::unix::process::CommandExt;
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn {}: {e}", binary.display()))?;
    let child_pid = child.id();
    let deadline = Instant::now() + Duration::from_secs(8);

    while Instant::now() < deadline {
        if let Ok(Some(exit)) = child.try_wait() {
            let detail = exit
                .code()
                .map(|c| c.to_string())
                .or_else(|| exit.signal().map(|s| format!("signal {s}")))
                .unwrap_or_else(|| "unknown".into());
            return Err(format!(
                "herdr-botd exited during startup ({detail}). Use `hc-bot daemon run` for details."
            ));
        }
        if let Ok(ep) = read_endpoint_file(&state_dir) {
            if ep.pid == child_pid && is_process_alive(ep.pid) {
                if let Ok(client) = DaemonClient::new(ep.clone()) {
                    if let Ok(health) = client.health().await {
                        if health.ok
                            && health.pid == Some(ep.pid)
                            && health.generation == Some(ep.generation)
                        {
                            write_json(&json!({
                                "ok": true,
                                "pid": ep.pid,
                                "port": ep.port,
                                "endpoint_path": state_dir.join("endpoint.json"),
                            }));
                            return Ok(0);
                        }
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let _ = child.kill();
    let _ = child.wait();
    Err("Timed out waiting for herdr-botd to become healthy".into())
}

async fn status_daemon(args: &[String]) -> Result<i32, String> {
    let (state_dir, _) = daemon_dirs(args);
    let ep = read_endpoint_file(&state_dir).ok();
    let pid = ep.as_ref().map(|e| e.pid).or_else(|| read_pid_file(&state_dir));
    let alive = pid.is_some_and(is_process_alive);
    let health = match (&ep, alive) {
        (Some(ep), true) => match DaemonClient::new(ep.clone()) {
            Ok(client) => client.health().await.ok(),
            Err(_) => None,
        },
        _ => None,
    };
    let running = alive && health.as_ref().is_some_and(|h| h.ok);
    write_json(&json!({
        "running": running,
        "pid": if alive { pid } else { None },
        "port": ep.as_ref().map(|e| e.port),
        "health": health,
    }));
    Ok(0)
}

async fn stop_daemon(args: &[String]) -> Result<i32, String> {
    let (state_dir, _) = daemon_dirs(args);
    let pid = read_pid_file(&state_dir)
        .or_else(|| read_endpoint_file(&state_dir).ok().map(|e| e.pid));
    let Some(pid) = pid.filter(|p| is_process_alive(*p)) else {
        cleanup_state_files(&state_dir);
        write_json(&json!({ "ok": true, "stopped": false, "pid": null }));
        return Ok(0);
    };

    if let Ok(raw) = i32::try_from(pid) {
        // SAFETY: Sending SIGTERM to the verified daemon PID.
        let _ = unsafe { libc::kill(raw, libc::SIGTERM) };
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline && is_process_alive(pid) {
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    if is_process_alive(pid) {
        if let Ok(raw) = i32::try_from(pid) {
            // SAFETY: Escalating to SIGKILL after 4s graceful shutdown timeout.
            let _ = unsafe { libc::kill(raw, libc::SIGKILL) };
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    cleanup_state_files(&state_dir);
    write_json(&json!({ "ok": true, "stopped": true, "pid": pid }));
    Ok(0)
}

pub fn is_spawn_not_found(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        ErrorKind::NotFound | ErrorKind::PermissionDenied
    )
}
