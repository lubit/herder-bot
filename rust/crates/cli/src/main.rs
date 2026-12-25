mod chat_cmd;
mod daemon_cmd;
mod flags;
mod mcp;
mod mem_cmd;
mod reply_cmd;
mod setup_cmd;
mod tui_cmd;
mod worker_cmd;

use std::env;
use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let result = dispatch(&args).await;
    match result {
        Ok(code) => ExitCode::from(code.clamp(0, 255) as u8),
        Err(msg) => {
            eprintln!("{msg}");
            ExitCode::from(1)
        }
    }
}

async fn dispatch(args: &[String]) -> Result<i32, String> {
    let Some(command) = args.first().map(String::as_str) else {
        return Err(usage().into());
    };
    let rest = &args[1..];
    match command {
        "daemon" => daemon_cmd::run_daemon_command(rest).await,
        "chat" => chat_cmd::run_chat_command(rest).await,
        "tui" => tui_cmd::run_tui_command(rest),
        "mem" => mem_cmd::run_mem_command(rest),
        "recall" => mem_cmd::run_recall_command(rest),
        "stats" => mem_cmd::run_stats_command(rest),
        "skill" => mem_cmd::run_skill_command(rest),
        "board" => worker_cmd::run_board_command(rest),
        "worker" => worker_cmd::run_worker_command(rest).await,
        "run" => worker_cmd::run_orchestration_command(rest).await,
        "mcp" => mcp::run_mcp_command().await,
        "reply" => reply_cmd::run_reply_command(rest),
        "setup" => setup_cmd::run_setup_command(rest),
        "-h" | "--help" | "help" => {
            println!("{}", usage());
            Ok(0)
        }
        "-V" | "--version" => {
            println!("hc-bot {}", env!("CARGO_PKG_VERSION"));
            Ok(0)
        }
        _ => Err(usage().into()),
    }
}

fn usage() -> &'static str {
    "Usage: hc-bot <daemon|chat|tui|mem|recall|stats|skill|board|worker|run|mcp|reply|setup>"
}
