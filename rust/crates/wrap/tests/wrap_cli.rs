use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn temp_fixture(label: &str) -> (PathBuf, PathBuf, PathBuf) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "hc-bot-wrap-int-{label}-{}-{nanos}",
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
fn wrapper_forwards_sigterm_to_child_group_and_exits_128_plus_sig() {
    let (root, worktree, attempt_dir) = temp_fixture("sigterm");
    let pid_file = attempt_dir.join("grandchild.pid");
    let mut wrapped = Command::new(env!("CARGO_BIN_EXE_hc-bot-wrap"))
        .args([
            "--worktree",
            worktree.to_str().unwrap(),
            "--attempt-dir",
            attempt_dir.to_str().unwrap(),
            "--isolation",
            "host",
            "--",
            "/bin/sh",
            "-c",
            "sleep 30 & echo $! > \"$1\"; wait",
            "sh",
            pid_file.to_str().unwrap(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    for _ in 0..50 {
        if pid_file.exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let grandchild_pid: i32 = fs::read_to_string(&pid_file)
        .expect("grandchild pid file missing")
        .trim()
        .parse()
        .unwrap();

    let wrapped_pid = i32::try_from(wrapped.id()).unwrap();
    // SAFETY: sends SIGTERM to the wrapper test process.
    unsafe { libc::kill(wrapped_pid, libc::SIGTERM) };
    let status = wrapped.wait().unwrap();
    assert_eq!(status.code(), Some(128 + libc::SIGTERM));

    let mut alive = true;
    for _ in 0..25 {
        // SAFETY: signal 0 checks process liveness without signaling.
        if unsafe { libc::kill(grandchild_pid, 0) } != 0 {
            alive = false;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!alive, "grandchild {grandchild_pid} survived SIGTERM");

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn wrapper_host_mode_rejects_missing_env_overrides() {
    let (root, worktree, attempt_dir) = temp_fixture("missing-env");
    let output = Command::new(env!("CARGO_BIN_EXE_hc-bot-wrap"))
        .args([
            "--worktree",
            worktree.to_str().unwrap(),
            "--attempt-dir",
            attempt_dir.to_str().unwrap(),
            "--isolation",
            "host",
            "--env-overrides",
            "--",
            "/usr/bin/true",
        ])
        .env_remove("HC_BOT_WORKER_ENV_OVERRIDES")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("Invalid Worker environment overrides")
    );
    fs::remove_dir_all(&root).unwrap();
}

#[cfg(target_os = "macos")]
#[test]
fn wrapper_sandbox_allows_worktree_write_and_denies_outside_read() {
    let (root, worktree, attempt_dir) = temp_fixture("sandbox");
    let secret_file = root.join("secret.txt");
    fs::write(&secret_file, "top-secret").unwrap();
    let marker = worktree.join("ok.txt");
    let output = Command::new(env!("CARGO_BIN_EXE_hc-bot-wrap"))
        .args([
            "--worktree",
            worktree.to_str().unwrap(),
            "--attempt-dir",
            attempt_dir.to_str().unwrap(),
            "--isolation",
            "sandbox",
            "--",
            "/bin/sh",
            "-c",
            &format!(
                "echo wrote > \"{}\" && ! cat \"{}\" >/dev/null 2>&1",
                marker.display(),
                secret_file.display()
            ),
        ])
        .env("HOME", "/Users/tester")
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(fs::read_to_string(&marker).unwrap().trim(), "wrote");
    fs::remove_dir_all(&root).unwrap();
}
