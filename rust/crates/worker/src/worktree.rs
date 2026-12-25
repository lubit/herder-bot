use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use crate::{WorkerError, WorkerResult, valid_line};

#[derive(Debug)]
pub(crate) struct Worktree {
    pub repo: PathBuf,
    pub common_dir: PathBuf,
}

impl Worktree {
    pub async fn resolve(path: &Path) -> WorkerResult<Self> {
        let repo = git_path(path, &["rev-parse", "--show-toplevel"]).await?;
        let common_dir = git_path(&repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).await?;
        Ok(Self { repo, common_dir })
    }

    pub async fn create(&self, path: &Path, branch: &str) -> WorkerResult<()> {
        git(&self.repo, &["worktree", "add", "-b", branch, "--", path_text(path)?, "HEAD"]).await?;
        Ok(())
    }
}

pub(crate) async fn remove_worktree(repo: &Path, path: &Path) -> WorkerResult<()> {
    // Git handles the dirty/locked checks. Never force removal.
    git(repo, &["worktree", "remove", "--", path_text(path)?]).await?;
    Ok(())
}

pub(crate) fn path_text(path: &Path) -> WorkerResult<&str> {
    path.to_str().filter(|value| path.is_absolute() && valid_line(value, 4096))
        .ok_or(WorkerError::InvalidInput("Invalid Worker filesystem path"))
}

async fn git_path(repo: &Path, args: &[&str]) -> WorkerResult<PathBuf> {
    let path = git(repo, args).await?;
    let path = std::str::from_utf8(&path).map_err(|_| WorkerError::InvalidInput("Invalid Git path encoding"))?;
    let path = Path::new(path.strip_suffix('\n').unwrap_or(path));
    path_text(path)?;
    Ok(path.canonicalize()?)
}

async fn git(repo: &Path, args: &[&str]) -> WorkerResult<Vec<u8>> {
    let failure = match args.get(1) {
        Some(&"add") => "Worker git worktree add failed",
        Some(&"remove") => "Worker git worktree remove failed",
        _ => "Worker git rev-parse failed",
    };
    let mut command = Command::new("/usr/bin/git");
    command.kill_on_drop(true).arg("-C").arg(repo)
        .args(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"])
        .args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    for (name, _) in std::env::vars_os() {
        if name.as_encoded_bytes().starts_with(b"GIT_") { command.env_remove(name); }
    }
    command.envs([
        ("GIT_CONFIG_GLOBAL", "/dev/null"),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        ("GIT_TERMINAL_PROMPT", "0"),
    ]);
    let output = tokio::time::timeout(Duration::from_secs(30), command.output()).await
        .map_err(|_| WorkerError::Unavailable(failure))??;
    if !output.status.success() { return Err(WorkerError::Unavailable(failure)); }
    Ok(output.stdout)
}
