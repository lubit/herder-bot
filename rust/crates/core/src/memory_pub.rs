use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::config::{
    assert_contained_path, is_valid_bot_id, read_bot_file_bytes_under, read_bot_file_under,
};
use crate::db::{
    DbHandle, PublishedMemoryRev, is_valid_published_rev, now_ms, read_published_memory_rev_in,
};
use crate::memory::{ItemEvidenceInput, refresh_item_evidence_in};
use crate::redact::{redact_text, sha256_hex};
use crate::repo_id::is_canonical_repo_id;
use crate::{CoreError, CoreResult};

const LOCK_FILENAME: &str = ".memory-git.lock";
const LOCK_TIMEOUT_MS: u64 = 5_000;
const PUBLISHED_DIRECTORY: &str = ".published";
const PUBLISHED_CURSOR_KEY: &str = "memory_published_rev";
const PUBLISHED_HISTORY_CURSOR_KEY: &str = "memory_published_history";
const RETAINED_PUBLICATIONS: usize = 4;
const ROLLBACK_CURSOR_KEY: &str = "memory_rollback_journal";
const LEGACY_ROLLBACK_CURSOR_KEY: &str = "memory_rollback";
const COMPILED_BEGIN: &str = "<!-- herdr-bot-compiled -->";
const COMPILED_END: &str = "<!-- /herdr-bot-compiled -->";
const CONTENT_HASH_PREFIX: &str = "<!-- content_hash: ";

#[derive(Debug, Clone)]
pub struct MemoryFileEdit {
    pub path: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

/// Exclusive cross-process directory lock on `memoryDir` (`flock` + `.memory-git.lock` PID file),
/// 100% interoperable with TS `acquirePidLock(root, ".memory-git.lock", 5000)` in `src/daemon/lock.ts`.
pub struct MemoryDirLock {
    lock_path: PathBuf,
    owner_dev: u64,
    owner_ino: u64,
    _lock_file: File,
    _guard_dir: File,
    root: PathBuf,
}

impl MemoryDirLock {
    pub fn acquire(memory_dir: &Path, secrets: &[String]) -> CoreResult<Self> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(memory_dir)
            .map_err(|e| {
                CoreError::Internal(format!(
                    "Create memory directory {}: {e}",
                    memory_dir.display()
                ))
            })?;
        let meta = fs::symlink_metadata(memory_dir).map_err(|e| {
            CoreError::Internal(format!(
                "Stat memory directory {}: {e}",
                memory_dir.display()
            ))
        })?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(CoreError::InvalidInput(
                "Memory requires a regular directory".to_string(),
            ));
        }
        let root = fs::canonicalize(memory_dir).map_err(|e| {
            CoreError::Internal(format!(
                "Canonicalize memory directory {}: {e}",
                memory_dir.display()
            ))
        })?;

        if let Ok(cwd) = std::env::current_dir()
            && let Ok(Some(top)) =
                run_git_raw(&cwd, &["rev-parse", "--show-toplevel"], true, None, None, secrets)
            && Path::new(top.trim_end()) == root.as_path()
        {
            return Err(CoreError::InvalidInput(
                "Memory must use a separate Git repository".to_string(),
            ));
        }

        let lock_path = root.join(LOCK_FILENAME);
        let deadline = Instant::now() + Duration::from_millis(LOCK_TIMEOUT_MS);
        loop {
            match acquire_pid_lock_once(&root, &lock_path) {
                Ok(lock) => return Ok(lock),
                Err(LockAttemptError::Busy) => {
                    if Instant::now() >= deadline {
                        return Err(CoreError::Unavailable {
                            code: "memory_locked",
                            message: format!(
                                "Memory Git repository is locked (lock: {})",
                                lock_path.display()
                            ),
                        });
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(LockAttemptError::Fatal(err)) => return Err(err),
            }
        }
    }

    pub fn guard_fd(&self) -> RawFd {
        self._guard_dir.as_raw_fd()
    }

    pub fn git<'a>(&'a self, secrets: &'a [String]) -> MemoryGit<'a> {
        MemoryGit {
            root: &self.root,
            secrets,
            guard_fd: Some(self.guard_fd()),
        }
    }
}

impl Drop for MemoryDirLock {
    fn drop(&mut self) {
        remove_owned_file(&self.lock_path, self.owner_dev, self.owner_ino);
    }
}

enum LockAttemptError {
    Busy,
    Fatal(CoreError),
}

fn matches_file(path: &Path, dev: u64, ino: u64) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.dev() == dev && m.ino() == ino)
        .unwrap_or(false)
}

fn remove_owned_file(path: &Path, dev: u64, ino: u64) {
    if matches_file(path, dev, ino) {
        let _ = fs::remove_file(path);
    }
}

fn is_live_pid(pid: i32) -> Result<bool, std::io::Error> {
    // SAFETY: kill(pid, 0) checks process existence without sending a signal.
    let rc = unsafe { libc::kill(pid, 0) };
    if rc == 0 {
        return Ok(true);
    }
    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(libc::ESRCH) => Ok(false),
        Some(libc::EPERM) => Ok(true),
        _ => Err(err),
    }
}

fn clear_stale_lock(lock_path: &Path) -> Result<(), LockAttemptError> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(lock_path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                LockAttemptError::Busy
            } else {
                LockAttemptError::Fatal(CoreError::Internal(format!(
                    "Open lock file {}: {e}",
                    lock_path.display()
                )))
            }
        })?;
    let info = file.metadata().map_err(|e| {
        LockAttemptError::Fatal(CoreError::Internal(format!(
            "Stat lock file {}: {e}",
            lock_path.display()
        )))
    })?;
    if !info.is_file()
        || info.nlink() != 1
        || info.len() > 64
        || !matches_file(lock_path, info.dev(), info.ino())
    {
        return Err(LockAttemptError::Fatal(CoreError::Internal(format!(
            "Invalid lock file: {}",
            lock_path.display()
        ))));
    }
    let mut raw = String::new();
    file.read_to_string(&mut raw).map_err(|e| {
        LockAttemptError::Fatal(CoreError::Internal(format!(
            "Read lock file {}: {e}",
            lock_path.display()
        )))
    })?;
    let trimmed = raw.trim();
    if !trimmed.is_empty() {
        let valid_digits = !trimmed.starts_with('0') && trimmed.bytes().all(|b| b.is_ascii_digit());
        let pid: i32 = if valid_digits {
            trimmed.parse().unwrap_or(-1)
        } else {
            -1
        };
        if pid <= 0 {
            return Err(LockAttemptError::Fatal(CoreError::Internal(format!(
                "Invalid lock PID: {}",
                lock_path.display()
            ))));
        }
        match is_live_pid(pid) {
            Ok(true) => return Err(LockAttemptError::Busy),
            Ok(false) => {}
            Err(e) => {
                return Err(LockAttemptError::Fatal(CoreError::Internal(format!(
                    "Check lock PID {pid}: {e}"
                ))));
            }
        }
    }
    remove_owned_file(lock_path, info.dev(), info.ino());
    Ok(())
}

fn open_lock_file_excl(lock_path: &Path) -> Result<File, LockAttemptError> {
    let open_once = || {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(lock_path)
    };
    match open_once() {
        Ok(f) => Ok(f),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            clear_stale_lock(lock_path)?;
            open_once().map_err(|e2| {
                if e2.kind() == std::io::ErrorKind::AlreadyExists {
                    LockAttemptError::Busy
                } else {
                    LockAttemptError::Fatal(CoreError::Internal(format!(
                        "Create lock file {}: {e2}",
                        lock_path.display()
                    )))
                }
            })
        }
        Err(e) => Err(LockAttemptError::Fatal(CoreError::Internal(format!(
            "Create lock file {}: {e}",
            lock_path.display()
        )))),
    }
}

fn acquire_pid_lock_once(root: &Path, lock_path: &Path) -> Result<MemoryDirLock, LockAttemptError> {
    let guard_dir = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(root)
        .map_err(|e| {
            LockAttemptError::Fatal(CoreError::Internal(format!(
                "Open memory lock directory {}: {e}",
                root.display()
            )))
        })?;
    // SAFETY: guard_dir is a valid open directory fd owned by this scope.
    let rc = unsafe { libc::flock(guard_dir.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc != 0 {
        return Err(LockAttemptError::Busy);
    }

    let mut lock_file = open_lock_file_excl(lock_path)?;
    let owner = lock_file.metadata().map_err(|e| {
        LockAttemptError::Fatal(CoreError::Internal(format!(
            "Stat lock file {}: {e}",
            lock_path.display()
        )))
    })?;
    let owner_dev = owner.dev();
    let owner_ino = owner.ino();
    if let Err(e) = lock_file.write_all(format!("{}\n", std::process::id()).as_bytes()) {
        remove_owned_file(lock_path, owner_dev, owner_ino);
        return Err(LockAttemptError::Fatal(CoreError::Internal(format!(
            "Write lock PID {}: {e}",
            lock_path.display()
        ))));
    }

    Ok(MemoryDirLock {
        lock_path: lock_path.to_path_buf(),
        owner_dev,
        owner_ino,
        _lock_file: lock_file,
        _guard_dir: guard_dir,
        root: root.to_path_buf(),
    })
}

pub struct MemoryGit<'a> {
    pub root: &'a Path,
    pub secrets: &'a [String],
    guard_fd: Option<RawFd>,
}

impl<'a> MemoryGit<'a> {
    pub fn run(
        &self,
        args: &[&str],
        allow_missing: bool,
        stdin_bytes: Option<&[u8]>,
    ) -> CoreResult<Option<String>> {
        run_git_raw(
            self.root,
            args,
            allow_missing,
            stdin_bytes,
            self.guard_fd,
            self.secrets,
        )
    }

    pub fn head(&self) -> CoreResult<Option<String>> {
        Ok(self
            .run(&["rev-parse", "--verify", "HEAD"], true, None)?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()))
    }

    pub fn paths(&self, args: &[&str]) -> CoreResult<Vec<String>> {
        let out = self.run(args, false, None)?.unwrap_or_default();
        Ok(out
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect())
    }
}

/// Clears `FD_CLOEXEC` on `guard_fd` strictly inside the forked child process right before
/// `exec`, so spawned `git` holds the directory `flock` even if the parent daemon dies
/// mid-command (matching TS `stdio: ["pipe", "pipe", "pipe", guardFd]` without leaking
/// `guard_fd` to unrelated concurrent subprocesses in the parent process).
fn inherit_guard_fd_in_child(cmd: &mut Command, guard_fd: RawFd) {
    // SAFETY: `fcntl(F_GETFD / F_SETFD)` is POSIX async-signal-safe and runs solely in
    // the forked child prior to `exec`.
    unsafe {
        cmd.pre_exec(move || {
            let flags = libc::fcntl(guard_fd, libc::F_GETFD);
            if flags < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::fcntl(guard_fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

fn run_git_raw(
    directory: &Path,
    args: &[&str],
    allow_missing: bool,
    stdin_bytes: Option<&[u8]>,
    guard_fd: Option<RawFd>,
    secrets: &[String],
) -> CoreResult<Option<String>> {
    let mut cmd = Command::new("git");
    cmd.env_clear();
    for (k, v) in std::env::vars() {
        if !k.starts_with("GIT_") {
            cmd.env(k, v);
        }
    }
    cmd.env("GIT_CONFIG_GLOBAL", "/dev/null");
    cmd.env("GIT_CONFIG_NOSYSTEM", "1");
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.args([
        "--literal-pathspecs",
        "-C",
        &directory.to_string_lossy(),
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "user.name=Herdr Bot",
        "-c",
        "user.email=herdr-bot@localhost",
    ]);
    cmd.args(args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    if let Some(fd) = guard_fd {
        inherit_guard_fd_in_child(&mut cmd, fd);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| CoreError::Internal(format!("Spawn git failed: {e}")))?;
    if let Some(bytes) = stdin_bytes
        && let Some(mut stdin) = child.stdin.take()
    {
        stdin
            .write_all(bytes)
            .map_err(|e| CoreError::Internal(format!("Write git stdin failed: {e}")))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| CoreError::Internal(format!("Wait git failed: {e}")))?;

    if output.status.success() {
        return Ok(Some(String::from_utf8_lossy(&output.stdout).into_owned()));
    }
    if allow_missing {
        return Ok(None);
    }
    let op = args.first().copied().unwrap_or("command");
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(CoreError::Internal(format!(
        "Memory git {op} failed: {}",
        redact_text(stderr.trim(), secrets)
    )))
}

fn is_item_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(crate) fn is_commit_id(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_view_path(path: &str) -> bool {
    if path == "USER.md" || path == "MEMORY.md" {
        return true;
    }
    if let Some(rest) = path.strip_prefix("bots/")
        && let Some(bot_id) = rest.strip_suffix("/MEMORY.md")
    {
        return !bot_id.contains('/') && is_valid_bot_id(bot_id);
    }
    if let Some(rest) = path.strip_prefix("knowledge/")
        && let Some(name) = rest.strip_suffix(".md")
    {
        return !name.contains('/') && is_valid_bot_id(name);
    }
    false
}

pub(crate) fn is_publishable_path(path: &str) -> bool {
    if is_view_path(path) {
        return true;
    }
    if let Some(rest) = path.strip_prefix("items/")
        && let Some(id) = rest.strip_suffix(".json")
    {
        return !id.contains('/') && is_item_id(id);
    }
    if let Some(rest) = path.strip_prefix("episodes/")
        && let Some((ym, file)) = rest.split_once('/')
        && let Some((y, m)) = ym.split_once('-')
        && y.len() == 4
        && y.bytes().all(|b| b.is_ascii_digit())
        && m.len() == 2
        && m.bytes().all(|b| b.is_ascii_digit())
        && let Some(id) = file.strip_suffix(".md")
    {
        return !id.contains('/') && is_item_id(id);
    }
    if let Some(rest) = path.strip_prefix("skills/") {
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() == 3 {
            let (slug, ver, file) = (parts[0], parts[1], parts[2]);
            let slug_ok = (1..=64).contains(&slug.len())
                && slug
                    .bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                && slug.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-')
                });
            let ver_ok = ver
                .strip_prefix('v')
                .is_some_and(|n| {
                    !n.is_empty()
                        && !n.starts_with('0')
                        && n.bytes().all(|b| b.is_ascii_digit())
                });
            let file_ok = matches!(file, "SKILL.md" | "manifest.json" | "oracle.sh");
            return slug_ok && ver_ok && file_ok;
        }
    }
    false
}

fn is_removable_compiled_path(path: &str) -> bool {
    if let Some(rest) = path.strip_prefix("items/")
        && let Some(id) = rest.strip_suffix(".json")
    {
        return !id.contains('/') && is_item_id(id);
    }
    if let Some(rest) = path.strip_prefix("knowledge/")
        && let Some(repo) = rest.strip_suffix(".md")
    {
        return !repo.contains('/') && is_canonical_repo_id(repo);
    }
    if let Some(rest) = path.strip_prefix("bots/")
        && let Some(bot_id) = rest.strip_suffix("/MEMORY.md")
    {
        return !bot_id.contains('/') && is_valid_bot_id(bot_id);
    }
    false
}

pub(crate) fn sync_directory(dir: &Path) -> CoreResult<()> {
    let f = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
        .map_err(|e| CoreError::Internal(format!("Open directory {} for fsync: {e}", dir.display())))?;
    f.sync_all()
        .map_err(|e| CoreError::Internal(format!("Fsync directory {}: {e}", dir.display())))?;
    Ok(())
}

pub(crate) fn write_atomic_bytes(path: &Path, bytes: &[u8], temporary: &Path, mode: u32) -> CoreResult<()> {
    if fs::symlink_metadata(temporary).is_ok() {
        let _ = fs::remove_file(temporary);
    }
    let result = (|| -> CoreResult<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .custom_flags(libc::O_NOFOLLOW)
            .open(temporary)
            .map_err(|e| {
                CoreError::Internal(format!(
                    "Create temporary file {}: {e}",
                    temporary.display()
                ))
            })?;
        f.write_all(bytes).map_err(|e| {
            CoreError::Internal(format!(
                "Write temporary file {}: {e}",
                temporary.display()
            ))
        })?;
        f.sync_all().map_err(|e| {
            CoreError::Internal(format!(
                "Fsync temporary file {}: {e}",
                temporary.display()
            ))
        })?;
        drop(f);
        fs::rename(temporary, path).map_err(|e| {
            CoreError::Internal(format!(
                "Rename {} -> {}: {e}",
                temporary.display(),
                path.display()
            ))
        })?;
        Ok(())
    })();
    if fs::symlink_metadata(temporary).is_ok() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn checked_memory_file_path(root: &Path, rel: &str) -> CoreResult<PathBuf> {
    if !is_publishable_path(rel) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid memory file path: {rel}"
        )));
    }
    let full = root.join(rel);
    assert_contained_path(root, &full)?;
    if let Ok(meta) = fs::symlink_metadata(&full)
        && !meta.is_file()
    {
        return Err(CoreError::InvalidInput(format!(
            "Memory path requires a regular file: {rel}"
        )));
    }
    Ok(full)
}

pub(crate) fn read_memory_file(root: &Path, rel: &str) -> CoreResult<Option<String>> {
    let full = checked_memory_file_path(root, rel)?;
    read_bot_file_under(root, &full)
}

fn write_memory_file(root: &Path, rel: &str, content: Option<&str>) -> CoreResult<()> {
    let full = checked_memory_file_path(root, rel)?;
    let Some(text) = content else {
        if fs::symlink_metadata(&full).is_ok() {
            fs::remove_file(&full).map_err(|e| {
                CoreError::Internal(format!("Remove memory file {}: {e}", full.display()))
            })?;
        }
        return Ok(());
    };
    if let Some(parent) = full.parent() {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|e| {
                CoreError::Internal(format!(
                    "Create memory subdir {}: {e}",
                    parent.display()
                ))
            })?;
    }
    let mode = if rel.ends_with("/oracle.sh") {
        0o700
    } else {
        0o600
    };
    let tmp = root.join(".git").join("herdr-memory-file.tmp");
    write_atomic_bytes(&full, text.as_bytes(), &tmp, mode)
}

fn append_ignore_rule(text: &str, rule: &str) -> String {
    let mut out = text.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(rule);
    out.push('\n');
    out
}

pub fn ensure_memory_repo(git: &MemoryGit<'_>, initialize: bool) -> CoreResult<()> {
    let dot_git = git.root.join(".git");
    match fs::symlink_metadata(&dot_git) {
        Ok(m) if !m.is_dir() => {
            return Err(CoreError::InvalidInput(
                "Memory requires a standalone Git repository".to_string(),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if !initialize {
                return Err(CoreError::Internal(
                    "Memory directory has no Git repository".to_string(),
                ));
            }
            if git
                .run(&["rev-parse", "--show-toplevel"], true, None)?
                .is_some()
            {
                return Err(CoreError::InvalidInput(
                    "Memory must use a separate Git repository".to_string(),
                ));
            }
            git.run(&["init", "-q"], false, None)?;
        }
        Err(e) => {
            return Err(CoreError::Internal(format!(
                "Stat {}: {e}",
                dot_git.display()
            )));
        }
    }
    let toplevel = git
        .run(&["rev-parse", "--show-toplevel"], false, None)?
        .unwrap_or_default();
    if Path::new(toplevel.trim_end()) != git.root {
        return Err(CoreError::Internal("Invalid memory Git root".to_string()));
    }
    Ok(())
}

fn ensure_published_ignore(git: &MemoryGit<'_>) -> CoreResult<()> {
    let gitignore_path = git.root.join(".gitignore");
    let existing_ignore = read_bot_file_under(git.root, &gitignore_path)?;
    if existing_ignore
        .as_deref()
        .is_some_and(|s| s.lines().any(|l| l == ".published/" || l == "/.published/"))
        && git
            .run(
                &[
                    "check-ignore",
                    "--no-index",
                    "-q",
                    "--",
                    &format!("{PUBLISHED_DIRECTORY}/"),
                ],
                true,
                None,
            )?
            .is_some()
    {
        return Ok(());
    }

    let tracked_ignore = git
        .run(&["ls-files", "--", ".gitignore"], false, None)?
        .unwrap_or_default();
    if tracked_ignore.is_empty() {
        let local_exclude = git.root.join(".git").join("info").join("exclude");
        let existing_exclude =
            read_bot_file_under(git.root, &local_exclude)?.unwrap_or_default();
        if !existing_exclude.lines().any(|l| l == "/.gitignore") {
            if let Some(parent) = local_exclude.parent() {
                DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(parent)
                    .map_err(|e| {
                        CoreError::Internal(format!(
                            "Create {}: {e}",
                            parent.display()
                        ))
                    })?;
            }
            let next_exclude = append_ignore_rule(&existing_exclude, "/.gitignore");
            let tmp = git.root.join(".git").join("info").join("exclude.tmp");
            write_atomic_bytes(&local_exclude, next_exclude.as_bytes(), &tmp, 0o600)?;
        }
    }

    let next_ignore = append_ignore_rule(existing_ignore.as_deref().unwrap_or(""), ".published/");
    let tmp = git.root.join(".git").join("herdr-published-ignore.tmp");
    write_atomic_bytes(&gitignore_path, next_ignore.as_bytes(), &tmp, 0o600)?;
    sync_directory(git.root)?;
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
struct JournalFileEntry {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct WriteJournal {
    id: String,
    database: String,
    pre_head: Option<String>,
    index: String,
    files: Vec<JournalFileEntry>,
}

fn journal_path(root: &Path) -> PathBuf {
    root.join(".git").join("herdr-memory-write.json")
}

fn write_cursor_key(root: &Path) -> String {
    format!("memory_write:{}", sha256_hex(root.to_string_lossy().as_bytes()))
}

pub(crate) fn publication_trailer(id: &str) -> String {
    format!("Herdr-Memory-Publication: {id}")
}

pub(crate) fn is_publication_commit(
    git: &MemoryGit<'_>,
    commit: &str,
    parent: Option<&str>,
    id: &str,
) -> CoreResult<bool> {
    let parents = git
        .run(&["show", "-s", "--format=%P", commit], false, None)?
        .unwrap_or_default();
    let body = git
        .run(&["show", "-s", "--format=%B", commit], false, None)?
        .unwrap_or_default();
    Ok(parents.trim_end() == parent.unwrap_or("")
        && body
            .trim_end()
            .ends_with(&format!("\n{}", publication_trailer(id))))
}

fn read_git_index(git: &MemoryGit<'_>, paths: &[String]) -> CoreResult<String> {
    if paths.is_empty() {
        return Ok(String::new());
    }
    let mut args: Vec<&str> = Vec::with_capacity(paths.len() + 4);
    args.extend(["ls-files", "--stage", "-z", "--"]);
    for p in paths {
        args.push(p.as_str());
    }
    Ok(git.run(&args, false, None)?.unwrap_or_default())
}

fn restore_git_index(git: &MemoryGit<'_>, paths: &[String], index: &str) -> CoreResult<()> {
    if read_git_index(git, paths)? == index {
        return Ok(());
    }
    let obj_fmt = git
        .run(&["rev-parse", "--show-object-format"], false, None)?
        .unwrap_or_default();
    let zero = if obj_fmt.trim() == "sha256" {
        "0".repeat(64)
    } else {
        "0".repeat(40)
    };
    let mut input = String::new();
    for p in paths {
        input.push_str(&format!("0 {zero}\t{p}\0"));
    }
    input.push_str(index);
    git.run(
        &["update-index", "-z", "--index-info"],
        false,
        Some(input.as_bytes()),
    )?;
    Ok(())
}

fn remove_write_journal(root: &Path) -> CoreResult<()> {
    let tmp = root.join(".git").join("herdr-memory-file.tmp");
    if fs::symlink_metadata(&tmp).is_ok() {
        let _ = fs::remove_file(&tmp);
    }
    let jp = journal_path(root);
    if fs::symlink_metadata(&jp).is_ok() {
        fs::remove_file(&jp).map_err(|e| {
            CoreError::Internal(format!(
                "Remove memory write journal {}: {e}",
                jp.display()
            ))
        })?;
    }
    sync_directory(&root.join(".git"))?;
    Ok(())
}

/// Reconciles any pending `.git/herdr-memory-write.json` write journal against SQLite,
/// rolling back uncommitted Git commits/files/index if SQLite did not record the write ID.
/// Mirrors TS `reconcileMemoryWrite()` in `src/memory/write-journal.ts`.
pub fn reconcile_memory_write(db: &DbHandle, git: &MemoryGit<'_>) -> CoreResult<()> {
    let jp = journal_path(git.root);
    let pending = match fs::symlink_metadata(&jp) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return prune_committed_published_views(db, git);
        }
        Err(e) => {
            return Err(CoreError::Internal(format!(
                "Stat memory write journal {}: {e}",
                jp.display()
            )));
        }
    };
    ensure_memory_repo(git, false)?;
    if !pending.is_file() {
        return Err(CoreError::Internal(
            "Invalid memory write journal".to_string(),
        ));
    }
    let raw = fs::read_to_string(&jp).map_err(|e| {
        CoreError::Internal(format!(
            "Read memory write journal {}: {e}",
            jp.display()
        ))
    })?;
    let journal: WriteJournal = serde_json::from_str(&raw)
        .map_err(|e| CoreError::Internal(format!("Invalid memory write journal JSON: {e}")))?;
    if Uuid::parse_str(&journal.id).is_err()
        || journal.pre_head.as_deref().is_some_and(|h| !is_commit_id(h))
        || journal.files.iter().any(|f| !is_publishable_path(&f.path))
    {
        return Err(CoreError::Internal(
            "Invalid memory write journal fields".to_string(),
        ));
    }
    if journal.database != db.database_identity() {
        return Err(CoreError::Internal(
            "Pending memory write belongs to another database".to_string(),
        ));
    }

    let ckey = write_cursor_key(git.root);
    let recorded: Option<(Option<String>, Option<String>)> = db.with_conn(|conn| {
        conn.query_row(
            "SELECT json_extract(meta_json, '$.id'), json_extract(meta_json, '$.commit')
             FROM reflection_cursors
             WHERE cursor_key = ?1",
            params![ckey],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("Read memory_write cursor failed: {e}")))
    })?;
    let head = git.head()?;
    let recorded_match = match recorded {
        Some((Some(ref id), ref commit)) if id == &journal.id => Some(commit.clone()),
        _ => None,
    };

    if let Some(recorded_commit) = recorded_match {
        if head != recorded_commit {
            return Err(CoreError::Internal(
                "Memory HEAD moved after the published write".to_string(),
            ));
        }
    } else {
        if head != journal.pre_head {
            let Some(ref cur_head) = head else {
                return Err(CoreError::Internal(
                    "Memory HEAD moved during a pending write".to_string(),
                ));
            };
            if !is_publication_commit(git, cur_head, journal.pre_head.as_deref(), &journal.id)? {
                return Err(CoreError::Internal(
                    "Memory HEAD moved during a pending write".to_string(),
                ));
            }
            if let Some(ref pre) = journal.pre_head {
                git.run(&["update-ref", "HEAD", pre, cur_head], false, None)?;
            } else {
                git.run(&["update-ref", "-d", "HEAD", cur_head], false, None)?;
            }
        }
        for entry in &journal.files {
            write_memory_file(git.root, &entry.path, entry.before.as_deref())?;
        }
        let paths: Vec<String> = journal.files.iter().map(|f| f.path.clone()).collect();
        restore_git_index(git, &paths, &journal.index)?;
    }

    remove_write_journal(git.root)?;
    prune_committed_published_views(db, git)
}

/// Checks inside an open SQLite connection/transaction whether a TS memory rollback journal
/// (`memory_rollback_journal`, plus legacy `memory_rollback`) is pending reconciliation.
pub fn assert_no_pending_rollback_in(conn: &Connection) -> CoreResult<()> {
    let mut stmt = conn
        .prepare(
            "SELECT meta_json
             FROM reflection_cursors
             WHERE cursor_key IN (?1, ?2)",
        )
        .map_err(|e| CoreError::Internal(format!("Prepare memory_rollback cursor query: {e}")))?;
    let rows: Vec<Option<String>> = stmt
        .query_map(params![ROLLBACK_CURSOR_KEY, LEGACY_ROLLBACK_CURSOR_KEY], |r| {
            r.get(0)
        })
        .map_err(|e| CoreError::Internal(format!("Query memory_rollback cursor failed: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("Read memory_rollback cursor row failed: {e}")))?;
    for meta_opt in rows {
        let status = meta_opt
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|v| v.get("status").and_then(Value::as_str).map(ToOwned::to_owned));
        // Fail closed on `pending` or an unparseable rollback journal so Rust never
        // advances Git HEAD over an interrupted TS rollback.
        if !matches!(status.as_deref(), Some("complete" | "aborted")) {
            return Err(CoreError::Conflict {
                code: "memory_rollback_pending",
                message: "Memory rollback is pending reconciliation".to_string(),
            });
        }
    }
    Ok(())
}

/// Checks if a pending memory rollback is recorded in SQLite (written by TS `rollbackMemoryCommit`).
pub fn assert_no_pending_rollback(db: &DbHandle) -> CoreResult<()> {
    db.with_conn(|conn| assert_no_pending_rollback_in(conn))
}

/// Startup recovery hook called by `CoreHandle::open`: if `memory_dir/.git` exists, acquires
/// the exclusive `.memory-git.lock`, reconciles any pending `.git/herdr-memory-write.json`
/// write journal against SQLite, rejects mutation if a TS `memory_rollback_journal` is
/// pending, installs an immutable `.published/<rev>` baseline when absent, and prunes any
/// orphaned `.published/` directories against the committed SQLite history.
pub fn reconcile_memory_on_startup(
    db: &DbHandle,
    memory_dir: &Path,
    secrets: &[String],
) -> CoreResult<()> {
    let dot_git = memory_dir.join(".git");
    match fs::symlink_metadata(&dot_git) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(CoreError::Internal(format!(
                "Stat {}: {e}",
                dot_git.display()
            )));
        }
    }
    let mem_lock = MemoryDirLock::acquire(memory_dir, secrets)?;
    let git = mem_lock.git(secrets);
    assert_no_pending_rollback(db)?;
    reconcile_memory_write(db, &git)?;
    ensure_published_baseline(db, &git)?;
    prune_committed_published_views(db, &git)?;
    Ok(())
}

/// Prunes any orphaned `.published/` directories against the committed SQLite
/// `memory_published_rev` and `memory_published_history` (keeping up to 4 revisions).
/// Caller MUST hold `MemoryDirLock`.
pub fn prune_committed_published_views(db: &DbHandle, git: &MemoryGit<'_>) -> CoreResult<()> {
    let retained = db.with_conn(|conn| {
        let tx = conn
            .transaction()
            .map_err(|e| CoreError::Internal(format!("prune_committed_published_views tx: {e}")))?;
        let rev = read_published_memory_rev_in(&tx)?;
        let keep = if matches!(rev, PublishedMemoryRev::Active(_)) {
            let mut list = previous_publications_in_with_limit(&tx, git, RETAINED_PUBLICATIONS)?;
            list.truncate(RETAINED_PUBLICATIONS);
            Some(list)
        } else {
            None
        };
        tx.commit().map_err(|e| {
            CoreError::Internal(format!("prune_committed_published_views commit: {e}"))
        })?;
        Ok(keep)
    })?;
    if let Some(ref keep) = retained {
        prune_published_views(git, keep);
    }
    Ok(())
}

/// Installs an immutable `.published/<rev>` baseline before mutating the worktree if SQLite
/// does not yet have a `memory_published_rev` cursor (mirrors TS `ensurePublishedBaseline`).
pub fn ensure_published_baseline(db: &DbHandle, git: &MemoryGit<'_>) -> CoreResult<()> {
    if !matches!(db.read_published_memory_rev()?, PublishedMemoryRev::Unset) {
        return Ok(());
    }
    ensure_memory_repo(git, true)?;
    db.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| CoreError::Internal(format!("ensure_published_baseline tx error: {e}")))?;
        if matches!(read_published_memory_rev_in(&tx)?, PublishedMemoryRev::Unset) {
            let _ = publish_memory_views_in(&tx, git)?;
        }
        tx.commit()
            .map_err(|e| CoreError::Internal(format!("ensure_published_baseline commit error: {e}")))?;
        Ok(())
    })
}

/// Reads the ordered list of previously retained published revisions (aligned with TS
/// `previousPublications()` in `src/memory/git-publication.ts:138-153`), falling back to
/// `.published/` directory mtimes if the prior writer had not yet written `memory_published_history`.
fn previous_publications_in(
    tx: &Transaction<'_>,
    git: &MemoryGit<'_>,
) -> CoreResult<Vec<String>> {
    previous_publications_in_with_limit(tx, git, RETAINED_PUBLICATIONS.saturating_sub(1))
}

fn previous_publications_in_with_limit(
    tx: &Transaction<'_>,
    git: &MemoryGit<'_>,
    max_total: usize,
) -> CoreResult<Vec<String>> {
    let PublishedMemoryRev::Active(current) = read_published_memory_rev_in(tx)? else {
        return Ok(Vec::new());
    };

    let raw_history: Option<Option<String>> = tx
        .query_row(
            "SELECT meta_json FROM reflection_cursors WHERE cursor_key = ?1",
            params![PUBLISHED_HISTORY_CURSOR_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("Read memory_published_history error: {e}")))?;
    if let Some(Some(meta)) = raw_history
        && let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&meta)
        && items.first().and_then(Value::as_str) == Some(current.as_str())
    {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for item in items {
            if let Some(rev) = item.as_str()
                && is_valid_published_rev(rev)
                && seen.insert(rev.to_string())
            {
                out.push(rev.to_string());
            }
        }
        return Ok(out);
    }

    let pub_dir = git.root.join(PUBLISHED_DIRECTORY);
    assert_contained_path(git.root, &pub_dir)?;
    let Ok(current_meta) = fs::symlink_metadata(pub_dir.join(&current)) else {
        return Ok(vec![current]);
    };
    let Ok(current_mtime) = current_meta.modified() else {
        return Ok(vec![current]);
    };

    let mut previous: Vec<(String, SystemTime)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&pub_dir) {
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
                continue;
            };
            if name == current || !is_valid_published_rev(&name) {
                continue;
            }
            if let Ok(meta) = fs::symlink_metadata(pub_dir.join(&name))
                && let Ok(mtime) = meta.modified()
                && mtime <= current_mtime
            {
                previous.push((name, mtime));
            }
        }
    }
    previous.sort_by_key(|(_, mtime)| std::cmp::Reverse(*mtime));

    let mut out = vec![current];
    for (rev, _) in previous.into_iter().take(max_total.saturating_sub(1)) {
        out.push(rev);
    }
    Ok(out)
}

/// Atomically publishes immutable compiled views (`MEMORY.md`, `USER.md`, `bots/*/MEMORY.md`,
/// `knowledge/*.md`) into `memoryDir/.published/<rev>/` and records BOTH `memory_published_rev`
/// and the 4-revision `memory_published_history` list inside the caller's active SQLite
/// `IMMEDIATE` transaction (aligned with TS `publishMemoryViews()`).
pub fn publish_memory_views_in(tx: &Transaction<'_>, git: &MemoryGit<'_>) -> CoreResult<Vec<String>> {
    ensure_published_ignore(git)?;
    let pub_dir = git.root.join(PUBLISHED_DIRECTORY);
    assert_contained_path(git.root, &pub_dir)?;
    let created_pub_dir = !pub_dir.exists();
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&pub_dir)
        .map_err(|e| {
            CoreError::Internal(format!(
                "Create published directory {}: {e}",
                pub_dir.display()
            ))
        })?;
    if created_pub_dir {
        sync_directory(git.root)?;
    }

    let rev = Uuid::new_v4().to_string();
    let mut retained: Vec<String> = Vec::with_capacity(RETAINED_PUBLICATIONS);
    let mut seen: HashSet<String> = HashSet::new();
    seen.insert(rev.clone());
    retained.push(rev.clone());
    for prev in previous_publications_in(tx, git)? {
        if retained.len() >= RETAINED_PUBLICATIONS {
            break;
        }
        if seen.insert(prev.clone()) {
            retained.push(prev);
        }
    }

    let tmp_name = format!(".tmp-{}", Uuid::new_v4().simple());
    let staging = pub_dir.join(&tmp_name);
    DirBuilder::new()
        .mode(0o700)
        .create(&staging)
        .map_err(|e| {
            CoreError::Internal(format!(
                "Create published staging dir {}: {e}",
                staging.display()
            ))
        })?;

    let stage_result = (|| -> CoreResult<()> {
        let mut candidate_paths: BTreeSet<String> = BTreeSet::new();
        candidate_paths.insert("MEMORY.md".to_string());
        candidate_paths.insert("USER.md".to_string());

        let bots_dir = git.root.join("bots");
        assert_contained_path(git.root, &bots_dir)?;
        if fs::symlink_metadata(&bots_dir).is_ok_and(|m| m.is_dir()) {
            for entry in fs::read_dir(&bots_dir).map_err(|e| {
                CoreError::Internal(format!("Read {}: {e}", bots_dir.display()))
            })? {
                let entry = entry.map_err(|e| {
                    CoreError::Internal(format!("Read entry in {}: {e}", bots_dir.display()))
                })?;
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false)
                    && let Some(name) = entry.file_name().to_str()
                {
                    let rel = format!("bots/{name}/MEMORY.md");
                    if is_view_path(&rel) {
                        candidate_paths.insert(rel);
                    }
                }
            }
        }

        let knowledge_dir = git.root.join("knowledge");
        assert_contained_path(git.root, &knowledge_dir)?;
        if fs::symlink_metadata(&knowledge_dir).is_ok_and(|m| m.is_dir()) {
            for entry in fs::read_dir(&knowledge_dir).map_err(|e| {
                CoreError::Internal(format!("Read {}: {e}", knowledge_dir.display()))
            })? {
                let entry = entry.map_err(|e| {
                    CoreError::Internal(format!(
                        "Read entry in {}: {e}",
                        knowledge_dir.display()
                    ))
                })?;
                if let Some(name) = entry.file_name().to_str() {
                    let rel = format!("knowledge/{name}");
                    if is_view_path(&rel) {
                        candidate_paths.insert(rel);
                    }
                }
            }
        }

        let mut dirs_to_sync: BTreeSet<PathBuf> = BTreeSet::new();
        dirs_to_sync.insert(staging.clone());
        let view_tmp = staging.join(".view.tmp");
        for rel in candidate_paths {
            let src = git.root.join(&rel);
            let Some(bytes) = read_bot_file_bytes_under(git.root, &src)? else {
                continue;
            };
            let dst = staging.join(&rel);
            if let Some(parent) = dst.parent() {
                DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(parent)
                    .map_err(|e| {
                        CoreError::Internal(format!(
                            "Create published staging subdir {}: {e}",
                            parent.display()
                        ))
                    })?;
                let mut cur = parent.to_path_buf();
                while cur != staging {
                    dirs_to_sync.insert(cur.clone());
                    let Some(p) = cur.parent() else { break };
                    cur = p.to_path_buf();
                }
            }
            write_atomic_bytes(&dst, &bytes, &view_tmp, 0o600)?;
        }

        let mut sorted_dirs: Vec<PathBuf> = dirs_to_sync.into_iter().collect();
        sorted_dirs.sort_by_key(|dir| std::cmp::Reverse(dir.as_os_str().len()));
        for dir in sorted_dirs {
            sync_directory(&dir)?;
        }

        let final_dir = pub_dir.join(&rev);
        fs::rename(&staging, &final_dir).map_err(|e| {
            CoreError::Internal(format!(
                "Publish memory view {} -> {}: {e}",
                staging.display(),
                final_dir.display()
            ))
        })?;
        sync_directory(&pub_dir)?;
        Ok(())
    })();

    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    stage_result?;

    let now_i64 = now_ms() as i64;
    let rev_meta = json!({ "rev": rev }).to_string();
    let history_meta = serde_json::to_string(&retained)
        .map_err(|e| CoreError::Internal(format!("Serialize memory_published_history: {e}")))?;
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(cursor_key) DO UPDATE SET last_run_at = excluded.last_run_at, meta_json = excluded.meta_json",
        params![PUBLISHED_CURSOR_KEY, now_i64, rev_meta],
    )
    .map_err(|e| CoreError::Internal(format!("Update memory_published_rev cursor error: {e}")))?;
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(cursor_key) DO UPDATE SET last_run_at = excluded.last_run_at, meta_json = excluded.meta_json",
        params![PUBLISHED_HISTORY_CURSOR_KEY, now_i64, history_meta],
    )
    .map_err(|e| CoreError::Internal(format!("Update memory_published_history cursor error: {e}")))?;

    Ok(retained)
}

pub fn prune_published_views(git: &MemoryGit<'_>, retained: &[String]) {
    let pub_dir = git.root.join(PUBLISHED_DIRECTORY);
    if assert_contained_path(git.root, &pub_dir).is_err() {
        return;
    }
    let Ok(entries) = fs::read_dir(&pub_dir) else {
        return;
    };
    let keep: HashSet<&str> = retained.iter().map(String::as_str).collect();
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        let is_tmp = name
            .strip_prefix(".tmp-")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric()));
        if (is_valid_published_rev(&name) || is_tmp) && !keep.contains(name.as_str()) {
            let _ = fs::remove_dir_all(pub_dir.join(&name));
        }
    }
}

/// Writes the write-journal, atomically updates all edited files under `memoryDir`, creates
/// a Git commit with the `Herdr-Memory-Publication: <uuid>` trailer, and records the durable
/// `memory_write:<sha256(root)>` cursor inside `tx`.
pub fn write_memory_commit_in(
    tx: &Transaction<'_>,
    git: &MemoryGit<'_>,
    db_identity: &str,
    subject: &str,
    edits: &[MemoryFileEdit],
) -> CoreResult<String> {
    ensure_memory_repo(git, true)?;
    let paths: Vec<String> = edits
        .iter()
        .map(|e| {
            if !is_publishable_path(&e.path) {
                return Err(CoreError::InvalidInput(format!(
                    "Invalid memory file path: {}",
                    e.path
                )));
            }
            Ok(e.path.clone())
        })
        .collect::<CoreResult<Vec<_>>>()?;

    let journal = WriteJournal {
        id: Uuid::new_v4().to_string(),
        database: db_identity.to_string(),
        pre_head: git.head()?,
        index: read_git_index(git, &paths)?,
        files: edits
            .iter()
            .map(|e| JournalFileEntry {
                path: e.path.clone(),
                before: e.before.clone(),
            })
            .collect(),
    };
    let jp = journal_path(git.root);
    let jp_tmp = git.root.join(".git").join("herdr-memory-write.json.tmp");
    let journal_bytes = serde_json::to_vec(&journal)
        .map_err(|e| CoreError::Internal(format!("Serialize write journal failed: {e}")))?;
    write_atomic_bytes(&jp, &journal_bytes, &jp_tmp, 0o600)?;
    sync_directory(&git.root.join(".git"))?;

    let tracked: HashSet<String> = if paths.is_empty() {
        HashSet::new()
    } else {
        let mut args: Vec<&str> = Vec::with_capacity(paths.len() + 3);
        args.extend(["ls-files", "-z", "--"]);
        for p in &paths {
            args.push(p.as_str());
        }
        git.paths(&args)?.into_iter().collect()
    };

    let added: Vec<&str> = edits
        .iter()
        .filter(|e| e.after.is_some() && !tracked.contains(&e.path))
        .map(|e| e.path.as_str())
        .collect();

    for edit in edits {
        write_memory_file(git.root, &edit.path, edit.after.as_deref())?;
    }

    if !added.is_empty() {
        let mut add_args: Vec<&str> = Vec::with_capacity(added.len() + 4);
        add_args.extend(["add", "-N", "-f", "--"]);
        add_args.extend(added.iter().copied());
        git.run(&add_args, false, None)?;
    }

    let added_set: HashSet<&str> = added.into_iter().collect();
    let included: Vec<&str> = paths
        .iter()
        .filter(|p| tracked.contains(p.as_str()) || added_set.contains(p.as_str()))
        .map(String::as_str)
        .collect();

    let trailer = publication_trailer(&journal.id);
    let mut commit_args: Vec<&str> = Vec::with_capacity(included.len() + 10);
    commit_args.extend([
        "commit",
        "-q",
        "--only",
        "--allow-empty",
        "-m",
        subject,
        "-m",
        &trailer,
    ]);
    if !included.is_empty() {
        commit_args.push("--");
        commit_args.extend(included.iter().copied());
    }
    git.run(&commit_args, false, None)?;

    let commit = git
        .head()?
        .ok_or_else(|| CoreError::Internal("Memory Git commit produced no HEAD".to_string()))?;

    let now_i64 = now_ms() as i64;
    let ckey = write_cursor_key(git.root);
    let meta = json!({ "id": journal.id, "commit": commit }).to_string();
    tx.execute(
        "INSERT INTO reflection_cursors(cursor_key, last_run_at, meta_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(cursor_key) DO UPDATE SET last_run_at = excluded.last_run_at, meta_json = excluded.meta_json",
        params![ckey, now_i64, meta],
    )
    .map_err(|e| CoreError::Internal(format!("Write memory_write cursor error: {e}")))?;

    Ok(commit)
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub(crate) struct MemoryItemRow {
    pub(crate) bot_id: String,
    pub(crate) scope: String,
    pub(crate) canonical_repo_id: Option<String>,
    pub(crate) repo_slug: Option<String>,
    pub(crate) kind: String,
    pub(crate) title: String,
    pub(crate) content_md: String,
    pub(crate) verified_level: String,
    pub(crate) pinned: i64,
    pub(crate) item_id: String,
    pub(crate) status: String,
    pub(crate) supersedes_id: Option<String>,
    pub(crate) evidence_episodes_json: String,
    pub(crate) linked_files_json: String,
    pub(crate) recall_count: i64,
    pub(crate) helpful_score: f64,
    pub(crate) last_recalled_at: Option<i64>,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

fn verified_weight(level: &str) -> f64 {
    match level {
        "verified" => 1.5,
        "pitfall" => 1.3,
        _ => 0.5,
    }
}

fn compact_text(text: &str, limit: usize) -> String {
    let mut out = String::with_capacity(text.len().min(limit * 4));
    let mut prev_ws = false;
    for ch in text.chars() {
        if ch.is_whitespace() || ch.is_control() {
            if !prev_ws && !out.is_empty() {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            prev_ws = false;
            if ch == '<' {
                out.push_str("&lt;");
            } else {
                out.push(ch);
            }
        }
    }
    let trimmed = out.trim();
    trimmed.chars().take(limit).collect()
}

fn format_item_sentence(item: &MemoryItemRow) -> String {
    format!(
        "- [{}] {} — {} ({})",
        item.verified_level,
        compact_text(&item.title, 100),
        compact_text(&item.content_md, 240),
        item.item_id
    )
}

fn manual_user_profile(markdown: &str) -> String {
    let mut out = Vec::new();
    let mut legacy_end: Option<String> = None;
    let mut in_compiled = false;
    for line in markdown.lines() {
        let trimmed = line.trim();
        if legacy_end.is_none()
            && !in_compiled
            && let Some(rest) = trimmed.strip_prefix("<!-- herdr-bot-start ")
            && let Some(tag) = rest.strip_suffix(" -->")
            && !tag.is_empty()
            && tag
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        {
            legacy_end = Some(format!("<!-- herdr-bot-end {tag} -->"));
            continue;
        }
        if let Some(ref end_marker) = legacy_end {
            if trimmed == end_marker {
                legacy_end = None;
            }
            continue;
        }
        if trimmed == COMPILED_BEGIN {
            in_compiled = true;
            continue;
        }
        if trimmed == COMPILED_END {
            in_compiled = false;
            continue;
        }
        if in_compiled {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix(CONTENT_HASH_PREFIX)
            && let Some(h) = rest.strip_suffix(" -->")
            && h.len() == 64
            && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            continue;
        }
        out.push(line);
    }
    out.join("\n").trim().to_string()
}

fn render_compiled_doc(
    title: &str,
    manual: &str,
    generated: &[String],
    budget: usize,
    hashed: bool,
) -> String {
    let header_src = if manual.is_empty() { title } else { manual };
    let first: Vec<&str> = header_src.lines().take(budget.saturating_sub(5)).collect();
    let overhead = if hashed { 4 } else { 3 };
    let max_gen = budget.saturating_sub(first.len() + overhead);
    let mut lines: Vec<String> = first.into_iter().map(ToOwned::to_owned).collect();
    lines.push(String::new());
    lines.push(COMPILED_BEGIN.to_string());
    lines.extend(generated.iter().take(max_gen).cloned());
    lines.push(COMPILED_END.to_string());
    let body = format!("{}\n", lines.join("\n"));
    if hashed {
        format!("{CONTENT_HASH_PREFIX}{} -->\n{body}", sha256_hex(body.as_bytes()))
    } else {
        body
    }
}

pub(crate) fn memory_item_document(item: &MemoryItemRow) -> CoreResult<String> {
    let mut doc = item.clone();
    doc.recall_count = 0;
    doc.last_recalled_at = None;
    let json = serde_json::to_string_pretty(&doc)
        .map_err(|e| CoreError::Internal(format!("Serialize memory item {}: {e}", item.item_id)))?;
    Ok(format!("{json}\n"))
}

fn load_all_memory_items(conn: &Connection) -> CoreResult<Vec<MemoryItemRow>> {
    let mut stmt = conn
        .prepare(
            "SELECT bot_id, scope, canonical_repo_id, repo_slug, kind, title, content_md,
                    verified_level, pinned, item_id, status, supersedes_id,
                    evidence_episodes_json, linked_files_json, recall_count, helpful_score,
                    last_recalled_at, created_at, updated_at
             FROM memory_items",
        )
        .map_err(|e| CoreError::Internal(format!("Prepare memory_items compile query: {e}")))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(MemoryItemRow {
                bot_id: r.get(0)?,
                scope: r.get(1)?,
                canonical_repo_id: r.get(2)?,
                repo_slug: r.get(3)?,
                kind: r.get(4)?,
                title: r.get(5)?,
                content_md: r.get(6)?,
                verified_level: r.get(7)?,
                pinned: r.get(8)?,
                item_id: r.get(9)?,
                status: r.get(10)?,
                supersedes_id: r.get(11)?,
                evidence_episodes_json: r.get(12)?,
                linked_files_json: r.get(13)?,
                recall_count: r.get(14)?,
                helpful_score: r.get(15)?,
                last_recalled_at: r.get(16)?,
                created_at: r.get(17)?,
                updated_at: r.get(18)?,
            })
        })
        .map_err(|e| CoreError::Internal(format!("Map memory_items compile query: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("Collect memory_items compile query: {e}")))?;
    Ok(rows)
}

/// Re-verifies live evidence for items that claim `verified` or reference episodes, persisting
/// downgrades/forgottens and returning `(scope, bot_id)` of any modified rows.
/// Mirrors TS `reconcileItemEvidence()` in `src/memory/memory-items.ts`.
pub fn reconcile_item_evidence_in(
    tx: &Transaction<'_>,
    now_i64: i64,
) -> CoreResult<Vec<(String, String)>> {
    let mut stmt = tx
        .prepare(
            "SELECT item_id, bot_id, scope, canonical_repo_id, kind,
                    verified_level, status, evidence_episodes_json
             FROM memory_items
             WHERE verified_level = 'verified'
                OR (status <> 'forgotten' AND evidence_episodes_json <> '[]')
             ORDER BY item_id ASC",
        )
        .map_err(|e| CoreError::Internal(format!("Prepare reconcile_item_evidence: {e}")))?;
    struct CheckRow {
        item_id: String,
        bot_id: String,
        scope: String,
        canonical_repo_id: Option<String>,
        kind: String,
        verified_level: String,
        status: String,
        evidence_episodes_json: String,
    }
    let rows = stmt
        .query_map([], |r| {
            Ok(CheckRow {
                item_id: r.get(0)?,
                bot_id: r.get(1)?,
                scope: r.get(2)?,
                canonical_repo_id: r.get(3)?,
                kind: r.get(4)?,
                verified_level: r.get(5)?,
                status: r.get(6)?,
                evidence_episodes_json: r.get(7)?,
            })
        })
        .map_err(|e| CoreError::Internal(format!("Map reconcile_item_evidence: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| CoreError::Internal(format!("Collect reconcile_item_evidence: {e}")))?;
    drop(stmt);

    let mut affected = Vec::new();
    for row in rows {
        let refreshed = refresh_item_evidence_in(
            tx,
            &ItemEvidenceInput {
                bot_id: &row.bot_id,
                scope: &row.scope,
                canonical_repo_id: row.canonical_repo_id.as_deref(),
                kind: &row.kind,
                verified_level: &row.verified_level,
                status: &row.status,
                evidence_episodes_json: &row.evidence_episodes_json,
            },
        )?;
        if refreshed.verified_level != row.verified_level
            || refreshed.status != row.status
            || refreshed.evidence_episodes_json != row.evidence_episodes_json
        {
            tx.execute(
                "UPDATE memory_items
                 SET verified_level = ?1, status = ?2, evidence_episodes_json = ?3, updated_at = ?4
                 WHERE item_id = ?5",
                params![
                    refreshed.verified_level,
                    refreshed.status,
                    refreshed.evidence_episodes_json,
                    now_i64,
                    row.item_id
                ],
            )
            .map_err(|e| CoreError::Internal(format!("Persist reconciled item evidence: {e}")))?;
            affected.push((row.scope, row.bot_id));
        }
    }
    Ok(affected)
}

pub fn bump_memory_epoch_in(tx: &Transaction<'_>, items: &[(String, String)]) -> CoreResult<()> {
    if items.is_empty() {
        return Ok(());
    }
    if items.iter().any(|(scope, _)| scope != "bot_private") {
        tx.execute(
            "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1",
            [],
        )
        .map_err(|e| CoreError::Internal(format!("Bump all chats frozen_memory_epoch: {e}")))?;
        return Ok(());
    }
    let bots: BTreeSet<&str> = items.iter().map(|(_, bot)| bot.as_str()).collect();
    for bot in bots {
        tx.execute(
            "UPDATE chats SET frozen_memory_epoch = frozen_memory_epoch + 1 WHERE bot_id = ?1",
            params![bot],
        )
        .map_err(|e| CoreError::Internal(format!("Bump bot chats frozen_memory_epoch: {e}")))?;
    }
    Ok(())
}

/// Compiles `memory_items` and active `skills_registry` into deterministic file edits
/// (`USER.md`, `MEMORY.md`, `bots/<bot_id>/MEMORY.md`, `knowledge/<canonical>.md`, `items/<id>.json`),
/// verifying no target file has uncommitted edits in `memoryDir`.
/// Mirrors TS `checkedCompilerEdits()` + `compileMemory()`.
pub fn checked_compiler_edits_in(
    tx: &Transaction<'_>,
    git: &MemoryGit<'_>,
) -> CoreResult<Vec<MemoryFileEdit>> {
    ensure_memory_repo(git, true)?;
    let tracked_paths = git.paths(&["ls-files", "-z"])?;
    let tracked_set: HashSet<&str> = tracked_paths.iter().map(String::as_str).collect();

    let mut all = load_all_memory_items(tx)?;
    for item in &mut all {
        let refreshed = refresh_item_evidence_in(
            tx,
            &ItemEvidenceInput {
                bot_id: &item.bot_id,
                scope: &item.scope,
                canonical_repo_id: item.canonical_repo_id.as_deref(),
                kind: &item.kind,
                verified_level: &item.verified_level,
                status: &item.status,
                evidence_episodes_json: &item.evidence_episodes_json,
            },
        )?;
        item.verified_level = refreshed.verified_level;
        item.status = refreshed.status;
        item.evidence_episodes_json = refreshed.evidence_episodes_json;
    }
    all.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| {
                verified_weight(&b.verified_level).total_cmp(&verified_weight(&a.verified_level))
            })
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.item_id.cmp(&b.item_id))
    });

    let active: Vec<&MemoryItemRow> = all.iter().filter(|i| i.status == "active").collect();
    let globals: Vec<&MemoryItemRow> = active
        .iter()
        .copied()
        .filter(|i| i.scope == "user_global" && i.kind == "preference")
        .collect();
    let shared: Vec<&MemoryItemRow> = active
        .iter()
        .copied()
        .filter(|i| i.scope == "repo_shared" && i.canonical_repo_id.is_some())
        .collect();
    let private_items: Vec<&MemoryItemRow> = active
        .iter()
        .copied()
        .filter(|i| i.scope == "bot_private")
        .collect();

    let skill_rows: Vec<(String, i64, String)> = {
        let mut stmt = tx
            .prepare(
                "SELECT skill_slug, version, repo_scope
                 FROM skills_registry
                 WHERE status = 'active'
                 ORDER BY skill_slug ASC, version ASC",
            )
            .map_err(|e| CoreError::Internal(format!("Query skills_registry for compile: {e}")))?;
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| CoreError::Internal(format!("Map skills_registry for compile: {e}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| CoreError::Internal(format!("Collect skills_registry for compile: {e}")))?
    };

    let skills_for = |scope: &str| -> Vec<String> {
        skill_rows
            .iter()
            .filter(|(_, _, s)| s == scope)
            .map(|(slug, ver, _)| format!("- Skill {} v{ver}", compact_text(slug, 64)))
            .collect()
    };

    let mut repos: BTreeSet<String> = BTreeSet::new();
    for row in &shared {
        if let Some(ref repo) = row.canonical_repo_id {
            repos.insert(repo.clone());
        }
    }
    for (_, _, scope) in &skill_rows {
        if is_canonical_repo_id(scope) {
            repos.insert(scope.clone());
        }
    }

    let mut bots: BTreeSet<String> = BTreeSet::new();
    bots.insert("main".to_string());
    for row in &private_items {
        if is_valid_bot_id(&row.bot_id) {
            bots.insert(row.bot_id.clone());
        }
    }

    let user_before = read_memory_file(git.root, "USER.md")?;
    let global_sentences: Vec<String> = globals.iter().map(|i| format_item_sentence(i)).collect();

    let mut desired: BTreeMap<String, String> = BTreeMap::new();
    desired.insert(
        "USER.md".to_string(),
        render_compiled_doc(
            "# USER",
            &manual_user_profile(user_before.as_deref().unwrap_or("")),
            &global_sentences,
            80,
            false,
        ),
    );

    for repo in repos {
        let entries: Vec<&MemoryItemRow> = shared
            .iter()
            .copied()
            .filter(|row| row.canonical_repo_id.as_deref() == Some(repo.as_str()))
            .collect();
        let heading = entries
            .iter()
            .find_map(|e| e.repo_slug.as_deref().filter(|s| is_valid_bot_id(s)))
            .unwrap_or(&repo);
        let mut generated = skills_for(&repo);
        generated.extend(entries.iter().map(|i| format_item_sentence(i)));
        desired.insert(
            format!("knowledge/{repo}.md"),
            render_compiled_doc(&format!("# {heading}"), "", &generated, 150, false),
        );
    }

    for bot in bots {
        let index_path = if bot == "main" {
            "MEMORY.md".to_string()
        } else {
            format!("bots/{bot}/MEMORY.md")
        };
        let mut generated = if bot == "main" {
            skills_for("*")
        } else {
            Vec::new()
        };
        generated.extend(
            private_items
                .iter()
                .filter(|row| row.bot_id == bot && row.canonical_repo_id.is_none())
                .map(|i| format_item_sentence(i)),
        );
        generated.extend(global_sentences.iter().cloned());
        desired.insert(
            index_path,
            render_compiled_doc("# MEMORY", "", &generated, 120, true),
        );
    }

    for item in &all {
        if item.status != "forgotten" {
            desired.insert(
                format!("items/{}.json", item.item_id),
                memory_item_document(item)?,
            );
        }
    }

    let mut all_paths: BTreeSet<String> = desired.keys().cloned().collect();
    for tracked in &tracked_paths {
        if is_removable_compiled_path(tracked) {
            all_paths.insert(tracked.clone());
        }
    }

    let mut edits = Vec::new();
    for path in all_paths {
        let before = if path == "USER.md" {
            user_before.clone()
        } else {
            read_memory_file(git.root, &path)?
        };
        let after = desired.get(&path).cloned();
        if before == after {
            continue;
        }
        if (path.starts_with("knowledge/") || path.starts_with("bots/"))
            && let Some(ref b) = before
            && !b.contains(COMPILED_BEGIN)
        {
            if let Some(ref a) = after {
                let bullets: Vec<String> = a
                    .lines()
                    .filter(|l| l.starts_with("- "))
                    .map(ToOwned::to_owned)
                    .collect();
                let merged = render_compiled_doc(
                    "# MEMORY",
                    b.trim(),
                    &bullets,
                    if path.starts_with("knowledge/") {
                        150
                    } else {
                        120
                    },
                    path.starts_with("bots/"),
                );
                edits.push(MemoryFileEdit {
                    path,
                    before,
                    after: Some(merged),
                });
            }
            continue;
        }
        edits.push(MemoryFileEdit {
            path,
            before,
            after,
        });
    }

    if edits.is_empty() {
        return Ok(edits);
    }

    let edit_paths: Vec<&str> = edits.iter().map(|e| e.path.as_str()).collect();
    let mut dirty_paths: HashSet<String> = HashSet::new();
    if let Some(base) = git.head()? {
        let mut args: Vec<&str> = Vec::with_capacity(edit_paths.len() + 5);
        args.extend(["diff", "--name-only", "-z", &base, "--"]);
        args.extend(edit_paths.iter().copied());
        dirty_paths.extend(git.paths(&args)?);
    }
    {
        let mut args: Vec<&str> = Vec::with_capacity(edit_paths.len() + 5);
        args.extend(["diff", "--cached", "--name-only", "-z", "--"]);
        args.extend(edit_paths.iter().copied());
        dirty_paths.extend(git.paths(&args)?);
    }
    for edit in &edits {
        if dirty_paths.contains(&edit.path)
            || (edit.path != "USER.md"
                && edit.before.is_some()
                && !tracked_set.contains(edit.path.as_str()))
        {
            return Err(CoreError::Conflict {
                code: "memory_dirty",
                message: format!("Memory file has uncommitted edits: {}", edit.path),
            });
        }
    }

    Ok(edits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publish_memory_views_retains_four_revisions_in_history_and_prunes_fifth() {
        let root = std::env::temp_dir().join(format!("herdr-pubhist-{}", Uuid::new_v4()));
        let mem_dir = root.join("memory");
        fs::create_dir_all(&mem_dir).unwrap();
        let db = DbHandle::open_in_memory().unwrap();

        let lock = MemoryDirLock::acquire(&mem_dir, &[]).unwrap();
        let git = lock.git(&[]);
        ensure_memory_repo(&git, true).unwrap();
        fs::write(mem_dir.join("USER.md"), "# USER\n").unwrap();

        let mut published_order = Vec::new();
        for i in 1..=5 {
            fs::write(mem_dir.join("MEMORY.md"), format!("# MEMORY v{i}\n")).unwrap();
            let retained = db
                .with_conn(|conn| {
                    let tx = conn
                        .transaction_with_behavior(TransactionBehavior::Immediate)
                        .unwrap();
                    let r = publish_memory_views_in(&tx, &git)?;
                    tx.commit().unwrap();
                    Ok(r)
                })
                .unwrap();
            prune_published_views(&git, &retained);
            published_order.push(retained[0].clone());
            assert_eq!(retained.len(), i.min(RETAINED_PUBLICATIONS));
        }

        // Verify SQLite `memory_published_history` has exact 4 newest revs [r5, r4, r3, r2].
        let expected: Vec<String> = published_order.iter().rev().take(4).cloned().collect();
        let stored_history: Vec<String> = db
            .with_conn(|conn| {
                let raw: String = conn
                    .query_row(
                        "SELECT meta_json FROM reflection_cursors WHERE cursor_key = ?1",
                        params![PUBLISHED_HISTORY_CURSOR_KEY],
                        |r| r.get(0),
                    )
                    .unwrap();
                Ok(serde_json::from_str(&raw).unwrap())
            })
            .unwrap();
        assert_eq!(stored_history, expected);

        let pub_dir = mem_dir.join(PUBLISHED_DIRECTORY);
        for rev in &expected {
            assert!(
                pub_dir.join(rev).is_dir(),
                "retained revision {rev} must remain on disk"
            );
        }
        assert!(
            !pub_dir.join(&published_order[0]).exists(),
            "oldest 5th revision {} must be pruned",
            published_order[0]
        );

        drop(lock);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn git_child_inherits_directory_flock_until_child_exits() {
        let root = std::env::temp_dir().join(format!("herdr-flock-inherit-{}", Uuid::new_v4()));
        let mem_dir = root.join("memory");
        fs::create_dir_all(&mem_dir).unwrap();

        let lock = MemoryDirLock::acquire(&mem_dir, &[]).unwrap();
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "sleep 0.25"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        inherit_guard_fd_in_child(&mut cmd, lock.guard_fd());
        let mut child = cmd.spawn().unwrap();

        // Simulate parent releasing/dropping its own handle while child is still executing.
        drop(lock);

        let probe_dir = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&mem_dir)
            .unwrap();
        // SAFETY: probe_dir is a valid open directory fd.
        let rc_while_alive =
            unsafe { libc::flock(probe_dir.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        assert_ne!(
            rc_while_alive, 0,
            "directory flock must stay held by inherited child fd even after parent drops lock"
        );

        let status = child.wait().unwrap();
        assert!(status.success());

        // SAFETY: probe_dir is a valid open directory fd.
        let rc_after_exit =
            unsafe { libc::flock(probe_dir.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        assert_eq!(
            rc_after_exit, 0,
            "directory flock must be released immediately after child exits"
        );

        drop(probe_dir);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn startup_reconcile_prunes_orphaned_published_dirs_to_four_committed_revs() {
        let root = std::env::temp_dir().join(format!("herdr-startup-prune-{}", Uuid::new_v4()));
        let mem_dir = root.join("memory");
        fs::create_dir_all(&mem_dir).unwrap();
        let db = DbHandle::open_in_memory().unwrap();

        // Initialize memory git repo & create 5 .published/<rev> directories plus a stale .tmp dir.
        {
            let lock = MemoryDirLock::acquire(&mem_dir, &[]).unwrap();
            let git = lock.git(&[]);
            ensure_memory_repo(&git, true).unwrap();
        }
        let pub_dir = mem_dir.join(PUBLISHED_DIRECTORY);
        let revs: Vec<String> = (1..=5).map(|_| Uuid::new_v4().to_string()).collect();
        for rev in &revs {
            let dir = pub_dir.join(rev);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("MEMORY.md"), format!("# MEMORY {rev}\n")).unwrap();
        }
        let stale_tmp = pub_dir.join(".tmp-orphaned123");
        fs::create_dir_all(&stale_tmp).unwrap();

        // SQLite committed `memory_published_rev = revs[4]` and `memory_published_history = [r5, r4, r3, r2]`
        // (simulating crash between SQLite commit and post-commit prune).
        let committed_history = vec![
            revs[4].clone(),
            revs[3].clone(),
            revs[2].clone(),
            revs[1].clone(),
        ];
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES (?1, 0, 1000, ?2), (?3, 0, 1000, ?4)",
                params![
                    PUBLISHED_CURSOR_KEY,
                    json!({ "rev": revs[4] }).to_string(),
                    PUBLISHED_HISTORY_CURSOR_KEY,
                    serde_json::to_string(&committed_history).unwrap(),
                ],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        reconcile_memory_on_startup(&db, &mem_dir, &[]).unwrap();

        for rev in &committed_history {
            assert!(
                pub_dir.join(rev).is_dir(),
                "committed revision {rev} must remain after startup prune"
            );
        }
        assert!(
            !pub_dir.join(&revs[0]).exists(),
            "orphaned 5th revision {} must be pruned on startup",
            revs[0]
        );
        assert!(
            !stale_tmp.exists(),
            "stale .tmp-* staging dir must be pruned on startup"
        );

        // If a pending TS `memory_rollback_journal` exists, startup check returns Conflict
        // rather than mutating Git or published views.
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES (?1, 0, 2000, ?2)",
                params![
                    ROLLBACK_CURSOR_KEY,
                    json!({
                        "id": Uuid::new_v4().to_string(),
                        "status": "pending"
                    })
                    .to_string(),
                ],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
        let err = reconcile_memory_on_startup(&db, &mem_dir, &[]).unwrap_err();
        assert!(matches!(
            err,
            CoreError::Conflict {
                code: "memory_rollback_pending",
                ..
            }
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dual_journal_coexistence_on_startup_blocks_without_touching_write_journal_or_head() {
        let root = std::env::temp_dir().join(format!("herdr-dual-journal-{}", Uuid::new_v4()));
        let mem_dir = root.join("memory");
        fs::create_dir_all(&mem_dir).unwrap();
        let db = DbHandle::open_in_memory().unwrap();

        let lock = MemoryDirLock::acquire(&mem_dir, &[]).unwrap();
        let git = lock.git(&[]);
        ensure_memory_repo(&git, true).unwrap();
        fs::write(mem_dir.join("MEMORY.md"), "# MEMORY\nBASE\n").unwrap();
        git.run(&["add", "MEMORY.md"], false, None).unwrap();
        git.run(&["commit", "-q", "-m", "base"], false, None).unwrap();
        let head_before = git.head().unwrap().unwrap();
        drop(lock);

        // Put a pending TS `memory_rollback_journal` in SQLite AND a coexisting
        // `.git/herdr-memory-write.json` on disk (with a 129-char ASCII knowledge filename that
        // would fail Rust's `is_publishable_path` if `reconcile_memory_write` ran first!)
        // plus an uncommitted worktree edit.
        let long_knowledge = format!("knowledge/{}.md", "a".repeat(129));
        let write_journal_bytes = serde_json::to_vec(&json!({
            "id": Uuid::new_v4().to_string(),
            "database": db.database_identity(),
            "pre_head": head_before,
            "index": "",
            "files": [{ "path": long_knowledge, "before": "old" }],
        }))
        .unwrap();
        let jp = mem_dir.join(".git").join("herdr-memory-write.json");
        fs::write(&jp, &write_journal_bytes).unwrap();
        fs::write(mem_dir.join("MEMORY.md"), "# MEMORY\nIN_FLIGHT_ROLLBACK\n").unwrap();

        let rb_meta = json!({
            "id": Uuid::new_v4().to_string(),
            "root": fs::canonicalize(&mem_dir).unwrap().to_string_lossy(),
            "target_commit": head_before,
            "pre_head": head_before,
            "expected_revert_parent": head_before,
            "paths": ["MEMORY.md"],
            "status": "pending"
        })
        .to_string();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES (?1, 0, 2000, ?2)",
                params![ROLLBACK_CURSOR_KEY, &rb_meta],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        let err = reconcile_memory_on_startup(&db, &mem_dir, &[]).unwrap_err();
        assert!(
            matches!(
                err,
                CoreError::Conflict {
                    code: "memory_rollback_pending",
                    ..
                }
            ),
            "must reject pending rollback BEFORE reading write journal, got {err:?}"
        );

        // Verify Git HEAD, worktree, baseline cursor, and BOTH journals remain 100% untouched.
        let lock2 = MemoryDirLock::acquire(&mem_dir, &[]).unwrap();
        assert_eq!(lock2.git(&[]).head().unwrap().as_deref(), Some(head_before.as_str()));
        drop(lock2);
        assert_eq!(
            fs::read_to_string(mem_dir.join("MEMORY.md")).unwrap(),
            "# MEMORY\nIN_FLIGHT_ROLLBACK\n"
        );
        assert_eq!(fs::read(&jp).unwrap(), write_journal_bytes);
        assert_eq!(db.read_published_memory_rev().unwrap(), PublishedMemoryRev::Unset);
        let rb_after: String = db
            .with_conn(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT meta_json FROM reflection_cursors WHERE cursor_key = ?1",
                        params![ROLLBACK_CURSOR_KEY],
                        |r| r.get(0),
                    )
                    .unwrap())
            })
            .unwrap();
        assert_eq!(rb_after, rb_meta);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reconcile_memory_write_prunes_orphaned_published_dirs_even_when_journal_missing() {
        let root = std::env::temp_dir().join(format!("herdr-online-prune-{}", Uuid::new_v4()));
        let mem_dir = root.join("memory");
        fs::create_dir_all(&mem_dir).unwrap();
        let db = DbHandle::open_in_memory().unwrap();

        let lock = MemoryDirLock::acquire(&mem_dir, &[]).unwrap();
        let git = lock.git(&[]);
        ensure_memory_repo(&git, true).unwrap();

        let pub_dir = mem_dir.join(PUBLISHED_DIRECTORY);
        let revs: Vec<String> = (1..=5).map(|_| Uuid::new_v4().to_string()).collect();
        for rev in &revs {
            let dir = pub_dir.join(rev);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("MEMORY.md"), format!("# MEMORY {rev}\n")).unwrap();
        }
        let orphan_tmp = pub_dir.join(".tmp-onlineorphan");
        fs::create_dir_all(&orphan_tmp).unwrap();

        let committed_history = vec![
            revs[4].clone(),
            revs[3].clone(),
            revs[2].clone(),
            revs[1].clone(),
        ];
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO reflection_cursors(cursor_key, last_rowid, last_run_at, meta_json)
                 VALUES (?1, 0, 1000, ?2), (?3, 0, 1000, ?4)",
                params![
                    PUBLISHED_CURSOR_KEY,
                    json!({ "rev": revs[4] }).to_string(),
                    PUBLISHED_HISTORY_CURSOR_KEY,
                    serde_json::to_string(&committed_history).unwrap(),
                ],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

        // No `.git/herdr-memory-write.json` exists (ENOENT): online `reconcile_memory_write`
        // must STILL prune the 5th orphan directory and `.tmp-*` cleanly!
        assert!(!mem_dir.join(".git").join("herdr-memory-write.json").exists());
        reconcile_memory_write(&db, &git).unwrap();

        for rev in &committed_history {
            assert!(pub_dir.join(rev).is_dir(), "committed {rev} must remain");
        }
        assert!(!pub_dir.join(&revs[0]).exists(), "5th orphan rev must be pruned");
        assert!(!orphan_tmp.exists(), "orphan .tmp-* must be pruned");

        drop(lock);
        let _ = fs::remove_dir_all(&root);
    }
}
