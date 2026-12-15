mod app;
mod commands;
mod editor;
mod inline_term;
mod live_region;
mod markdown;
mod text;
mod thinking;

use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;

use clap::Parser;
use crossterm::event::{DisableBracketedPaste, EnableBracketedPaste};
use crossterm::execute;
use crossterm::terminal::{self, disable_raw_mode, enable_raw_mode};
use herdr_bot_protocol::{default_config_dir, default_state_dir, detect_live_endpoint};

use crate::app::{AppConfig, run_app};
use crate::inline_term::InlineTerminal;
use crate::text::{Palette, osc_7501};

#[derive(Debug, Parser)]
#[command(name = "hc-bot-tui", about = "Herdr Bot native Rust TUI")]
struct Cli {
    #[arg(long, default_value = "default")]
    chat: String,

    #[arg(long)]
    repo: Option<String>,

    #[arg(long)]
    cwd: Option<PathBuf>,

    #[arg(long)]
    provider: Option<String>,

    #[arg(long)]
    model: Option<String>,

    #[arg(long = "state-dir")]
    state_dir: Option<PathBuf>,

    #[arg(long = "config-dir")]
    config_dir: Option<PathBuf>,
}

/// RAII terminal guard that enables raw mode and bracketed paste (explicitly keeping
/// mouse capture OFF so native Herdr text selection and scrollback stay intact),
/// and guarantees clean restoration on normal exit or panic.
struct TerminalGuard;

impl TerminalGuard {
    fn enter() -> io::Result<Self> {
        enable_raw_mode()?;
        let mut stdout = io::stdout();
        execute!(stdout, EnableBracketedPaste)?;
        Ok(Self)
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore_terminal();
    }
}

fn restore_terminal() {
    let _ = disable_raw_mode();
    let mut stdout = io::stdout();
    let _ = execute!(stdout, DisableBracketedPaste);
    let _ = write!(stdout, "\x1b[0m{}", osc_7501("idle"));
    let _ = stdout.flush();
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();

    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        anyhow::bail!("hc-bot-tui requires an interactive TTY");
    }

    let state_dir = cli.state_dir.unwrap_or_else(default_state_dir);
    let config_dir = cli.config_dir.unwrap_or_else(default_config_dir);
    let cwd = cli
        .cwd
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let repo_slug = cli
        .repo
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            cwd.file_name()
                .and_then(|n| n.to_str())
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| "local".to_string());

    let Some(endpoint) = detect_live_endpoint(&state_dir).await else {
        anyhow::bail!(
            "herdr-botd is not running or unhealthy (checked {})",
            state_dir.join("endpoint.json").display()
        );
    };

    // Install panic hook that restores terminal raw mode / paste mode before printing panic.
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore_terminal();
        prev_hook(info);
    }));

    let _guard = TerminalGuard::enter()?;
    let (cols, rows) = terminal::size().unwrap_or((80, 24));
    let palette = Palette::from_env();
    let inline_term = InlineTerminal::new(io::stdout(), cols, rows, palette.color);

    let config = AppConfig {
        chat_id: cli.chat.trim().to_string(),
        repo_slug,
        cwd,
        state_dir,
        config_dir,
        explicit_provider: cli.provider,
        explicit_model: cli.model,
        palette,
        poll_tty_size: true,
    };

    run_app(config, endpoint, inline_term).await
}
