mod app;
mod commands;
mod editor;
mod files;
mod inline_term;
mod live_region;
mod markdown;
mod text;
mod thinking;

use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;

use clap::Parser;
use crossterm::cursor::{RestorePosition, SavePosition, Show};
use crossterm::event::{
    DisableBracketedPaste, DisableFocusChange, DisableMouseCapture, EnableBracketedPaste,
};
use crossterm::execute;
use crossterm::style::ResetColor;
use crossterm::terminal::{
    self, EndSynchronizedUpdate, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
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

#[derive(Clone, Copy)]
struct TerminalBaseline {
    #[cfg(unix)]
    termios: libc::termios,
}

impl TerminalBaseline {
    fn capture() -> io::Result<Self> {
        #[cfg(unix)]
        {
            let mut termios = std::mem::MaybeUninit::uninit();
            // SAFETY: stdin is a TTY and tcgetattr initializes termios on success.
            if unsafe { libc::tcgetattr(libc::STDIN_FILENO, termios.as_mut_ptr()) } == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self {
                termios: unsafe { termios.assume_init() },
            })
        }
        #[cfg(not(unix))]
        Ok(Self {})
    }

    fn restore(&self) -> io::Result<()> {
        #[cfg(unix)]
        loop {
            // SAFETY: termios was captured from this descriptor before entering raw mode.
            if unsafe { libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &self.termios) } == 0 {
                break;
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
        Ok(())
    }
}

#[cfg(unix)]
struct ExternalTtySignals(Vec<(libc::c_int, libc::sigaction)>);

#[cfg(unix)]
impl ExternalTtySignals {
    fn install() -> io::Result<Self> {
        extern "C" fn handle_signal(_: libc::c_int) {}

        // Keyboard signals reach the entire foreground process group. Catch them
        // in the TUI while the child owns the TTY. exec restores the child's defaults.
        let mut signals = Self(Vec::new());
        // SAFETY: sigaction contains integer fields and a signal mask initialized below.
        let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
        action.sa_sigaction = handle_signal as *const () as libc::sighandler_t;
        action.sa_flags = libc::SA_RESTART;
        // SAFETY: The address points to a writable signal mask in action.
        unsafe { libc::sigemptyset(&mut action.sa_mask) };
        for signal in [libc::SIGINT, libc::SIGQUIT] {
            let mut previous = std::mem::MaybeUninit::uninit();
            // SAFETY: Both arguments point to valid sigaction storage, and previous
            // is initialized on success.
            if unsafe { libc::sigaction(signal, &action, previous.as_mut_ptr()) } == -1 {
                return Err(io::Error::last_os_error());
            }
            signals.0.push((signal, unsafe { previous.assume_init() }));
        }
        Ok(signals)
    }
}

#[cfg(unix)]
impl Drop for ExternalTtySignals {
    fn drop(&mut self) {
        for (signal, previous) in &self.0 {
            // SAFETY: previous stores the disposition returned by sigaction for this signal.
            unsafe { libc::sigaction(*signal, previous, std::ptr::null_mut()) };
        }
    }
}

/// Owns the terminal modes for the inline TUI and hands them over to external tools.
pub(crate) struct TerminalGuard {
    baseline: TerminalBaseline,
    #[cfg(unix)]
    external_tty_signals: Option<ExternalTtySignals>,
}

impl TerminalGuard {
    fn enter(baseline: TerminalBaseline) -> io::Result<Self> {
        let guard = Self {
            baseline,
            #[cfg(unix)]
            external_tty_signals: None,
        };
        enable_tui_modes()?;
        Ok(guard)
    }

    pub(crate) fn suspend_for_external_tty(&mut self) -> io::Result<()> {
        #[cfg(unix)]
        {
            self.external_tty_signals = Some(ExternalTtySignals::install()?);
        }
        execute!(io::stdout(), SavePosition, DisableBracketedPaste)?;
        disable_raw_mode()?;
        self.baseline.restore()
    }

    pub(crate) fn resume_after_external_tty(&mut self) -> io::Result<()> {
        // The child may have exited without restoring its modes. Restore the baseline
        // before crossterm saves it again when entering raw mode.
        self.baseline.restore()?;
        execute!(
            io::stdout(),
            EndSynchronizedUpdate,
            LeaveAlternateScreen,
            RestorePosition,
            DisableMouseCapture,
            DisableFocusChange,
            Show,
            ResetColor,
        )?;
        enable_tui_modes()?;
        #[cfg(unix)]
        {
            self.external_tty_signals = None;
        }
        Ok(())
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore_terminal(&self.baseline);
    }
}

fn enable_tui_modes() -> io::Result<()> {
    enable_raw_mode()?;
    execute!(io::stdout(), EnableBracketedPaste)
}

fn restore_terminal(baseline: &TerminalBaseline) {
    let _ = disable_raw_mode();
    let _ = baseline.restore();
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

    let baseline = TerminalBaseline::capture()?;
    // Restore terminal modes before the panic hook prints the error.
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore_terminal(&baseline);
        prev_hook(info);
    }));

    let mut guard = TerminalGuard::enter(baseline)?;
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

    run_app(config, endpoint, inline_term, &mut guard).await
}
