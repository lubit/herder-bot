mod env;
mod sandbox;

use std::collections::BTreeMap;
use std::io;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

use env::{child_environment, host_environment, is_valid_path_arg};
use sandbox::{contains, discover_binary_literals, owned_directory, seatbelt_profile};

const USAGE: &str = "Usage: hc-bot-wrap --worktree <path> --attempt-dir <path> [--git-dir <path>] [--isolation host|sandbox] [--env-overrides] -- <program> [args...]";

static CHILD_PID: AtomicI32 = AtomicI32::new(0);
static CHILD_HAS_PGROUP: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Isolation {
    Host,
    Sandbox,
}

impl Isolation {
    fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "host" => Ok(Self::Host),
            "sandbox" => Ok(Self::Sandbox),
            _ => Err(format!("Invalid isolation mode: {raw}")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedArgs {
    worktree: String,
    attempt_dir: String,
    git_dir: Option<String>,
    isolation: Isolation,
    env_overrides: bool,
    program: String,
    args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LaunchPlan {
    command: String,
    args: Vec<String>,
    cwd: PathBuf,
    env: BTreeMap<String, String>,
}

fn take_flag_value<'a>(
    flag: &str,
    inline: Option<&'a str>,
    iter: &mut impl Iterator<Item = &'a str>,
) -> Result<String, String> {
    if let Some(value) = inline {
        return Ok(value.to_string());
    }
    iter.next()
        .map(str::to_string)
        .ok_or_else(|| format!("Missing value for {flag}\n{USAGE}"))
}

fn parse_cli(argv: &[String]) -> Result<ParsedArgs, String> {
    let sep = argv
        .iter()
        .position(|arg| arg == "--")
        .ok_or_else(|| USAGE.to_string())?;
    let tail = &argv[sep + 1..];
    let Some(program) = tail.first() else {
        return Err(USAGE.to_string());
    };
    if program.is_empty() || program.starts_with('-') {
        return Err(USAGE.to_string());
    }

    let mut worktree = None;
    let mut attempt_dir = None;
    let mut git_dir = None;
    let mut isolation = Isolation::Sandbox;
    let mut env_overrides = false;

    let mut iter = argv[..sep].iter().map(String::as_str);
    while let Some(token) = iter.next() {
        let (flag, inline) = match token.split_once('=') {
            Some((k, v)) if k.starts_with("--") => (k, Some(v)),
            _ => (token, None),
        };
        match flag {
            "--worktree" => worktree = Some(take_flag_value(flag, inline, &mut iter)?),
            "--attempt-dir" => attempt_dir = Some(take_flag_value(flag, inline, &mut iter)?),
            "--git-dir" => git_dir = Some(take_flag_value(flag, inline, &mut iter)?),
            "--isolation" => {
                let raw = take_flag_value(flag, inline, &mut iter)?;
                isolation = Isolation::parse(&raw)?;
            }
            "--env-overrides" => {
                if inline.is_some() {
                    return Err(USAGE.to_string());
                }
                env_overrides = true;
            }
            _ => return Err(format!("Unknown option: {token}\n{USAGE}")),
        }
    }

    let worktree = worktree.filter(|s| !s.is_empty()).ok_or_else(|| USAGE.to_string())?;
    let attempt_dir = attempt_dir
        .filter(|s| !s.is_empty())
        .ok_or_else(|| USAGE.to_string())?;

    Ok(ParsedArgs {
        worktree,
        attempt_dir,
        git_dir,
        isolation,
        env_overrides,
        program: program.clone(),
        args: tail[1..].to_vec(),
    })
}

fn plan_launch(
    parsed: &ParsedArgs,
    env: &[(String, String)],
    current_exe: &std::path::Path,
    argv0: Option<&str>,
) -> Result<LaunchPlan, String> {
    if parsed.isolation == Isolation::Sandbox && !cfg!(target_os = "macos") {
        return Err("The worker sandbox requires macOS Seatbelt".to_string());
    }
    let worktree = owned_directory(&parsed.worktree, false)?;
    let attempt_dir = owned_directory(&parsed.attempt_dir, true)?;
    let attempt_parent = attempt_dir
        .parent()
        .ok_or_else(|| "Attempt directory must have a parent directory".to_string())?;
    if contains(&worktree, &attempt_dir) || contains(attempt_parent, &worktree) {
        return Err("The worktree and attempt areas overlap".to_string());
    }
    let git_dir = match parsed.git_dir.as_deref() {
        Some(raw) => Some(owned_directory(raw, false)?),
        None => None,
    };

    let worktree_str = worktree
        .to_str()
        .ok_or_else(|| "Expected a valid UTF-8 worktree path".to_string())?;
    let attempt_str = attempt_dir
        .to_str()
        .ok_or_else(|| "Expected a valid UTF-8 attempt path".to_string())?;
    if !is_valid_path_arg(worktree_str) || !is_valid_path_arg(attempt_str) {
        return Err("Expected an absolute path".to_string());
    }

    if parsed.isolation == Isolation::Host {
        let child_env = host_environment(env, worktree_str, attempt_str, parsed.env_overrides)?;
        return Ok(LaunchPlan {
            command: parsed.program.clone(),
            args: parsed.args.clone(),
            cwd: worktree,
            env: child_env,
        });
    }

    let binary_literals = discover_binary_literals(current_exe, argv0);
    let exe_dir = current_exe.parent().and_then(|p| p.to_str());
    let profile = seatbelt_profile(
        &worktree,
        &attempt_dir,
        git_dir.as_deref(),
        env,
        &binary_literals,
    )?;
    let mut args = Vec::with_capacity(2 + 1 + parsed.args.len());
    args.push("-p".to_string());
    args.push(profile);
    args.push(parsed.program.clone());
    args.extend(parsed.args.iter().cloned());

    let child_env = child_environment(env, worktree_str, attempt_str, exe_dir);
    Ok(LaunchPlan {
        command: "/usr/bin/sandbox-exec".to_string(),
        args,
        cwd: worktree,
        env: child_env,
    })
}

const FORWARDED_SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGHUP, libc::SIGINT];

extern "C" fn forward_signal(sig: libc::c_int) {
    let pid = CHILD_PID.load(Ordering::Relaxed);
    if pid <= 0 {
        return;
    }
    if CHILD_HAS_PGROUP.load(Ordering::Relaxed) {
        // SAFETY: kill with negative pid targets the child's own process group.
        if unsafe { libc::kill(-pid, sig) } == 0 {
            return;
        }
    }
    // SAFETY: fallback to the direct child pid if process group signaling failed.
    unsafe {
        libc::kill(pid, sig);
    }
}

struct SignalGuard {
    previous: Vec<(libc::c_int, libc::sigaction)>,
}

impl SignalGuard {
    fn install() -> io::Result<Self> {
        let mut previous = Vec::with_capacity(FORWARDED_SIGNALS.len());
        for sig in FORWARDED_SIGNALS {
            let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
            action.sa_sigaction = forward_signal as *const () as usize;
            action.sa_flags = libc::SA_RESTART;
            // SAFETY: sigemptyset initializes a stack sigset_t.
            unsafe { libc::sigemptyset(&mut action.sa_mask) };
            let mut old: libc::sigaction = unsafe { std::mem::zeroed() };
            // SAFETY: action and old are properly initialized sigaction structs.
            if unsafe { libc::sigaction(sig, &action, &mut old) } != 0 {
                let err = io::Error::last_os_error();
                for (prev_sig, prev_act) in previous.into_iter().rev() {
                    unsafe { libc::sigaction(prev_sig, &prev_act, std::ptr::null_mut()) };
                }
                return Err(err);
            }
            previous.push((sig, old));
        }
        Ok(Self { previous })
    }
}

impl Drop for SignalGuard {
    fn drop(&mut self) {
        CHILD_PID.store(0, Ordering::Relaxed);
        CHILD_HAS_PGROUP.store(false, Ordering::Relaxed);
        for (sig, prev_act) in self.previous.iter().rev() {
            // SAFETY: restores the prior sigaction captured during install.
            unsafe { libc::sigaction(*sig, prev_act, std::ptr::null_mut()) };
        }
    }
}

struct TtyForegroundGuard {
    fd: libc::c_int,
    original_pgrp: libc::pid_t,
}

impl TtyForegroundGuard {
    fn transfer_if_foreground(child_pid: libc::pid_t) -> Option<Self> {
        // SAFETY: queries whether stdin is a controlling TTY owned by our process group.
        if unsafe { libc::isatty(libc::STDIN_FILENO) } != 1 {
            return None;
        }
        let our_pgrp = unsafe { libc::getpgrp() };
        let current_fg = unsafe { libc::tcgetpgrp(libc::STDIN_FILENO) };
        if current_fg != our_pgrp || current_fg <= 0 {
            return None;
        }
        // SAFETY: ignore SIGTTOU briefly so tcsetpgrp does not stop this wrapper.
        let prev_ttou = unsafe { libc::signal(libc::SIGTTOU, libc::SIG_IGN) };
        let rc = unsafe { libc::tcsetpgrp(libc::STDIN_FILENO, child_pid) };
        unsafe { libc::signal(libc::SIGTTOU, prev_ttou) };
        (rc == 0).then_some(Self {
            fd: libc::STDIN_FILENO,
            original_pgrp: our_pgrp,
        })
    }
}

impl Drop for TtyForegroundGuard {
    fn drop(&mut self) {
        let prev_ttou = unsafe { libc::signal(libc::SIGTTOU, libc::SIG_IGN) };
        unsafe { libc::tcsetpgrp(self.fd, self.original_pgrp) };
        unsafe { libc::signal(libc::SIGTTOU, prev_ttou) };
    }
}

fn spawn_and_wait(plan: &LaunchPlan) -> Result<i32, String> {
    let mut cmd = Command::new(&plan.command);
    cmd.args(&plan.args)
        .current_dir(&plan.cwd)
        .env_clear()
        .envs(&plan.env)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    // Place the wrapped child in its own process group so forwarded signals reach grandchildren.
    // SAFETY: setpgid(0, 0) is async-signal-safe.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setpgid(0, 0) == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        });
    }

    let _sig_guard = SignalGuard::install().map_err(|e| format!("install signal handlers: {e}"))?;
    let mut child = cmd.spawn().map_err(|e| format!("spawn {}: {e}", plan.command))?;
    let child_pid = i32::try_from(child.id()).map_err(|_| "child pid overflow".to_string())?;
    CHILD_HAS_PGROUP.store(true, Ordering::Relaxed);
    CHILD_PID.store(child_pid, Ordering::Relaxed);
    let _tty_guard = TtyForegroundGuard::transfer_if_foreground(child_pid);

    let status = child
        .wait()
        .map_err(|e| format!("wait for child failed: {e}"))?;
    drop(_tty_guard);
    Ok(status
        .code()
        .or_else(|| status.signal().map(|sig| 128 + sig))
        .unwrap_or(1))
}

fn run_wrapper(raw_args: &[String]) -> Result<i32, String> {
    let argv0 = raw_args.first().map(String::as_str);
    let parsed = parse_cli(if raw_args.len() > 1 { &raw_args[1..] } else { &[] })?;
    let env: Vec<(String, String)> = std::env::vars().collect();
    let current_exe = std::env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
    let plan = plan_launch(&parsed, &env, &current_exe, argv0)?;
    spawn_and_wait(&plan)
}

fn main() {
    let raw_args: Vec<String> = std::env::args().collect();
    match run_wrapper(&raw_args) {
        Ok(code) => std::process::exit(code),
        Err(message) => {
            eprintln!("hc-bot-wrap: {message}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    fn temp_fixture(label: &str) -> (PathBuf, PathBuf, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "hc-bot-wrap-main-{label}-{}-{nanos}",
            std::process::id()
        ));
        let worktree = root.join("worktree");
        let attempt_dir = root.join("attempts").join("current");
        fs::create_dir_all(&worktree).unwrap();
        fs::create_dir_all(&attempt_dir).unwrap();
        fs::set_permissions(&attempt_dir, fs::Permissions::from_mode(0o700)).unwrap();
        (
            fs::canonicalize(root).unwrap(),
            fs::canonicalize(worktree).unwrap(),
            fs::canonicalize(attempt_dir).unwrap(),
        )
    }

    #[test]
    fn parses_cli_flags_and_rejects_invalid_invocations() {
        let ok = parse_cli(&[
            "--worktree".into(),
            "/wt".into(),
            "--attempt-dir=/att".into(),
            "--git-dir".into(),
            "/git".into(),
            "--isolation".into(),
            "host".into(),
            "--env-overrides".into(),
            "--".into(),
            "/bin/sh".into(),
            "-c".into(),
            "echo hi".into(),
        ])
        .unwrap();
        assert_eq!(ok.worktree, "/wt");
        assert_eq!(ok.attempt_dir, "/att");
        assert_eq!(ok.git_dir.as_deref(), Some("/git"));
        assert_eq!(ok.isolation, Isolation::Host);
        assert!(ok.env_overrides);
        assert_eq!(ok.program, "/bin/sh");
        assert_eq!(ok.args, vec!["-c", "echo hi"]);

        assert!(parse_cli(&[]).is_err());
        assert!(parse_cli(&["--worktree".into(), "/wt".into(), "--attempt-dir".into(), "/att".into()]).is_err());
        assert!(parse_cli(&[
            "--worktree".into(), "/wt".into(),
            "--attempt-dir".into(), "/att".into(),
            "--".into(), "-bad".into(),
        ]).is_err());
        assert!(parse_cli(&[
            "--worktree".into(), "/wt".into(),
            "--attempt-dir".into(), "/att".into(),
            "--isolation".into(), "bogus".into(),
            "--".into(), "/usr/bin/true".into(),
        ]).is_err());
        assert!(parse_cli(&[
            "--worktree".into(), "/wt".into(),
            "--attempt-dir".into(), "/att".into(),
            "--unknown".into(),
            "--".into(), "/usr/bin/true".into(),
        ]).is_err());
    }

    #[test]
    fn plan_launch_rejects_overlapping_paths() {
        let (root, _worktree, attempt_dir) = temp_fixture("overlap");
        let parsed = ParsedArgs {
            worktree: root.to_str().unwrap().to_string(),
            attempt_dir: attempt_dir.to_str().unwrap().to_string(),
            git_dir: None,
            isolation: Isolation::Host,
            env_overrides: false,
            program: "/usr/bin/true".to_string(),
            args: vec![],
        };
        let err = plan_launch(&parsed, &[], std::path::Path::new("/usr/local/bin/hc-bot-wrap"), None)
            .unwrap_err();
        assert!(err.contains("overlap"), "unexpected error: {err}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn host_launch_passes_exit_code_and_sanitized_env() {
        let (root, worktree, attempt_dir) = temp_fixture("host-exit");
        let parsed = ParsedArgs {
            worktree: worktree.to_str().unwrap().to_string(),
            attempt_dir: attempt_dir.to_str().unwrap().to_string(),
            git_dir: None,
            isolation: Isolation::Host,
            env_overrides: true,
            program: "/bin/sh".to_string(),
            args: vec![
                "-c".to_string(),
                r#"test "$NO_PROXY" = configured && test -z "$HERDR_BOT_TOKEN" && test "$HC_BOT_ATTEMPT_DIR" = "$1" || exit 1; exit 42"#.to_string(),
                "sh".to_string(),
                attempt_dir.to_str().unwrap().to_string(),
            ],
        };
        let env = vec![
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("NO_PROXY".to_string(), "host".to_string()),
            ("HERDR_BOT_TOKEN".to_string(), "secret".to_string()),
            (
                env::WORKER_ENV_OVERRIDES.to_string(),
                r#"{"NO_PROXY":"configured","HERDR_BOT_LEAK":"nope"}"#.to_string(),
            ),
        ];
        let plan = plan_launch(
            &parsed,
            &env,
            std::path::Path::new("/usr/local/bin/hc-bot-wrap"),
            None,
        )
        .unwrap();
        assert_eq!(spawn_and_wait(&plan).unwrap(), 42);
        fs::remove_dir_all(&root).unwrap();
    }
}
