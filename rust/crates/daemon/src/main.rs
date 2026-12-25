mod hook_listener;
mod http;
mod server;
mod threads;
mod worker_http;
mod ws;

#[cfg(test)]
mod tests;

use std::io::{self, Write};
use std::path::PathBuf;

use anyhow::{Context, Result, ensure};
use clap::Parser;
use herdr_bot_core::{CoreConfig, CoreHandle, InstanceLock};
use herdr_bot_protocol::{EndpointFile, default_config_dir, default_state_dir};
use rand::TryRngCore;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::signal::unix::{Signal, SignalKind, signal};

use crate::server::ServerState;

#[derive(Parser)]
#[command(name = "herdr-botd", version, about = "Herdr Bot local daemon")]
struct Args {
    #[arg(long, default_value_os_t = default_state_dir())]
    state_dir: PathBuf,
    #[arg(long, default_value_os_t = default_config_dir())]
    config_dir: PathBuf,
    #[arg(long)]
    cwd: Option<PathBuf>,
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    #[arg(long, default_value_t = 0)]
    port: u16,
    #[arg(long)]
    token: Option<String>,
    #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u64).range(1..))]
    generation: u64,
}

fn random_token() -> Result<String> {
    let mut random = [0; 32];
    rand::rngs::OsRng
        .try_fill_bytes(&mut random)
        .map_err(|error| anyhow::anyhow!("Cannot generate daemon token: {error}"))?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    Ok(random
        .into_iter()
        .flat_map(|byte| {
            [
                HEX[(byte >> 4) as usize] as char,
                HEX[(byte & 15) as usize] as char,
            ]
        })
        .collect())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    let token = match args.token {
        Some(token) => token,
        None => random_token()?,
    };
    ensure!(
        token.len() >= 16 && token.bytes().all(|byte| byte.is_ascii_graphic()),
        "The daemon token must contain at least 16 printable ASCII characters without spaces"
    );

    let state_dir = std::path::absolute(args.state_dir)?;
    let config = CoreConfig {
        state_dir: state_dir.clone(),
        config_dir: std::path::absolute(args.config_dir)?,
        cwd: std::path::absolute(args.cwd.unwrap_or(std::env::current_dir()?))?,
        env: std::env::vars_os()
            .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
            .collect(),
    };
    let sigint = signal(SignalKind::interrupt())?;
    let sigterm = signal(SignalKind::terminate())?;
    let mut lock = InstanceLock::acquire(&state_dir)?;
    let core = CoreHandle::open(config.clone()).await?;
    let state = ServerState::new(core.clone(), &config, &token, args.generation);

    let result = async {
        let listener = TcpListener::bind((args.host.as_str(), args.port))
            .await
            .with_context(|| format!("Cannot bind {}:{}", args.host, args.port))?;
        let endpoint = EndpointFile {
            port: listener.local_addr()?.port(),
            token,
            pid: std::process::id(),
            generation: args.generation,
        };
        lock.write_endpoint(&endpoint)?;
        {
            let mut stdout = io::stdout().lock();
            writeln!(
                stdout,
                "{}",
                json!({
                    "ok": true, "pid": endpoint.pid, "port": endpoint.port,
                    "endpoint_path": state_dir.join("endpoint.json"),
                })
            )?;
            stdout.flush()?;
        }
        server::serve(listener, state, shutdown_signal(sigint, sigterm)).await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;
    let shutdown = core.shutdown().await;
    result?;
    shutdown?;
    Ok(())
}

async fn shutdown_signal(mut sigint: Signal, mut sigterm: Signal) {
    tokio::select! {
        _ = sigint.recv() => {},
        _ = sigterm.recv() => {},
    }
}
