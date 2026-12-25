use std::collections::BTreeMap;
use std::fs::{self, DirBuilder};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use herdr_bot_core::{
    DiscoverAgentsOptions, ResolvedCliLaunch, WorkerIsolation, ensure_private_directory,
    find_bot_directory, find_executable_in_path, parse_safe_env_overrides, read_bot_settings, resolve_worker_launch,
};
use serde_json::json;
use uuid::Uuid;

use crate::guard::{ATTEMPT_LABEL, WorkerAgent, terminal_name};
use crate::hc_client::TerminalRunRequest;
use crate::protocol::assert_attempt_directory;
use crate::worktree::{Worktree, path_text};
use crate::{WorkerError, WorkerResult};

pub(crate) const BOT_LABEL: &str = "herdr.bot";
pub(crate) const RUN_LABEL: &str = "herdr.bot_run";
pub(crate) const WORK_LABEL: &str = "herdr.bot_work";
pub(crate) const WORKER_ENV_OVERRIDES: &str = "HC_BOT_WORKER_ENV_OVERRIDES";

#[derive(Debug, Clone)]
pub struct DispatcherOptions {
    pub state_dir: PathBuf,
    pub config_dir: Option<PathBuf>,
    pub worktrees_dir: Option<PathBuf>,
    pub startup_timeout: Duration,
}

impl DispatcherOptions {
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir, config_dir: None, worktrees_dir: None, startup_timeout: Duration::from_secs(60) }
    }
}

pub(crate) struct WorkerTask {
    pub chat_id: String,
    pub bot_id: String,
    pub external_id: String,
    pub run_tag: Option<String>,
    pub attempt_id: Uuid,
    pub repo_path: String,
    pub agent: WorkerAgent,
    pub title: String,
    pub task_spec: String,
    pub space_id: Option<String>,
}

impl WorkerTask {
    pub fn source(&self) -> &'static str { if self.run_tag.is_some() { "run" } else { "bot" } }
}

pub(crate) struct LaunchPlan {
    pub work_id: String,
    pub run_id: Uuid,
    pub branch: String,
    pub tree: Worktree,
    pub worktree_path: PathBuf,
    pub attempt_path: PathBuf,
    base: PathBuf,
    wrapper: PathBuf,
    isolation: WorkerIsolation,
    agent: ResolvedCliLaunch,
}

impl LaunchPlan {
    pub async fn new(options: &DispatcherOptions, task: &WorkerTask) -> WorkerResult<Self> {
        let bot = task.bot_id.clone();
        let config_dir = options.config_dir.clone();
        let agent = task.agent;
        let (wrapper, isolation, agent) = tokio::task::spawn_blocking(move || {
            let wrapper = resolve_wrapper()?;
            let (isolation, agent) = agent_settings(config_dir.as_deref(), &bot, agent)?;
            Ok::<_, WorkerError>((wrapper, isolation, agent))
        }).await.map_err(|_| WorkerError::Unavailable("Worker launch settings could not be resolved"))??;
        let tree = Worktree::resolve(Path::new(&task.repo_path)).await?;
        let base = std::path::absolute(&options.state_dir)?;
        let worktrees = match &options.worktrees_dir {
            Some(dir) => std::path::absolute(dir)?,
            None => home_dir().join(".herdr/worktrees"),
        };
        let repo_name = tree.repo.file_name().ok_or(WorkerError::InvalidInput("Invalid repository root"))?;
        let run_id = Uuid::new_v4();
        let worktree_path = worktrees.join(repo_name).join(format!("bot-{run_id}"));
        let attempt_path = base.join("attempts").join(task.attempt_id.to_string());
        path_text(&worktree_path)?;
        path_text(&attempt_path)?;
        Ok(Self { work_id: Uuid::new_v4().to_string(), run_id, branch: format!("bot/{run_id}"), tree,
            worktree_path, attempt_path, base, wrapper, isolation, agent })
    }

    pub fn prepare_directory(&self) -> WorkerResult<String> {
        let attempts = self.base.join("attempts");
        ensure_private_directory(&self.base)?;
        ensure_private_directory(&attempts)?;
        let worktree_parent = self.worktree_path.parent().expect("worktree has a parent");
        DirBuilder::new().recursive(true).mode(0o700).create(worktree_parent)?;
        DirBuilder::new().mode(0o700).create(&self.attempt_path)?;
        assert_attempt_directory(&self.attempt_path, None)
    }

    pub fn terminal_request(&self, task: &WorkerTask) -> WorkerResult<TerminalRunRequest> {
        let worktree = path_text(&self.worktree_path)?;
        let attempt = path_text(&self.attempt_path)?;
        let common = path_text(&self.tree.common_dir)?;
        let isolation = match self.isolation { WorkerIsolation::Host => "host", WorkerIsolation::Sandbox => "sandbox" };
        let mut labels = BTreeMap::from([
            (ATTEMPT_LABEL.into(), task.attempt_id.to_string()), (BOT_LABEL.into(), task.bot_id.clone()),
            (WORK_LABEL.into(), self.work_id.clone()), ("herdr.bot_repo".into(), path_text(&self.tree.repo)?.into()),
            ("herdr.bot_git_common".into(), common.into()), ("herdr.bot_agent".into(), task.agent.to_string()),
            ("herdr.bot_isolation".into(), isolation.into()),
        ]);
        if let Some(run) = &task.run_tag { labels.insert(RUN_LABEL.into(), run.clone()); }
        if let Some(space) = &task.space_id { labels.insert("herdr.bot_space".into(), space.clone()); }

        let mut argv = [path_text(&self.wrapper)?, "--worktree", worktree, "--attempt-dir", attempt,
            "--git-dir", common, "--isolation", isolation].map(str::to_owned).to_vec();
        let mut env = BTreeMap::new();
        if self.isolation == WorkerIsolation::Host && !self.agent.env_overrides.is_empty() {
            argv.push("--env-overrides".into());
            let overrides = parse_safe_env_overrides(&self.agent.env_overrides)?;
            env.insert(WORKER_ENV_OVERRIDES.into(), serde_json::to_string(&overrides)?);
        }
        argv.extend(["--".into(), self.agent.command.clone()]);
        argv.extend(self.agent.argv_prefix.iter().cloned());
        if task.agent == WorkerAgent::Agy && self.isolation == WorkerIsolation::Host
            && !self.agent.argv_prefix.iter().any(|arg| arg == "--settings" || arg.starts_with("--settings=")) {
            argv.extend(["--settings".into(), json!({"trustedWorkspaces": [self.worktree_path.canonicalize()?]}).to_string()]);
        }
        Ok(TerminalRunRequest { name: terminal_name(task.attempt_id), cwd: worktree.into(), argv, labels, env })
    }
}

fn home_dir() -> PathBuf {
    std::env::home_dir().unwrap_or_else(|| PathBuf::from("/var/empty"))
}

fn agent_settings(config: Option<&Path>, bot: &str, agent: WorkerAgent) -> WorkerResult<(WorkerIsolation, ResolvedCliLaunch)> {
    let home = home_dir();
    let env_config = std::env::var_os("HERDR_BOT_CONFIG_DIR").filter(|path| !path.is_empty()).map(PathBuf::from);
    let explicit = config.or(env_config.as_deref());
    let default = home.join(".config/herdr-core");
    let dir = find_bot_directory(explicit.unwrap_or(&default), bot);
    if dir.is_none() && (bot != "main" || explicit.is_some()) {
        return Err(WorkerError::NotFound("Unknown or unsafe Bot"));
    }
    let settings = dir.as_deref().map(read_bot_settings).transpose()?.unwrap_or_default();
    let isolation = settings.worker.isolation.unwrap_or(if bot == "main" { WorkerIsolation::Host } else { WorkerIsolation::Sandbox });
    let path = std::env::var("PATH").unwrap_or_default();
    let zdotdir = std::env::var_os("ZDOTDIR").filter(|path| !path.is_empty()).map(PathBuf::from);
    let app_home = std::env::var_os("HERDR_APP_HOME").filter(|path| !path.is_empty()).map(PathBuf::from);
    let launch = resolve_worker_launch(agent.as_str(), isolation, &DiscoverAgentsOptions {
        bot_id: bot, home_dir: &home, herdr_app_home: app_home, path_env: &path, zdotdir: zdotdir.as_deref(),
        bot_agents: &settings.agents, allow_shell_launcher: settings.allow_shell_launcher.unwrap_or(true),
        shell_probe_timeout: Duration::from_millis(1500), disable_cache: false,
    })?;
    Ok((isolation, launch))
}

fn resolve_wrapper() -> WorkerResult<PathBuf> {
    let executable = |path: &Path| fs::metadata(path).is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o111 != 0);
    if let Some(sibling) = std::env::current_exe()?.parent().map(|dir| dir.join("hc-bot-wrap"))
        && executable(&sibling) {
        return Ok(sibling);
    }
    let path = std::env::var("PATH").unwrap_or_default();
    if let Some(configured) = std::env::var_os("HERDR_BOT_WRAP_BIN").filter(|path| !path.is_empty()) {
        let configured = PathBuf::from(configured);
        if configured.components().count() == 1 && !configured.is_absolute() {
            return find_executable_in_path(configured.to_str().unwrap_or_default(), &path)
                .map(PathBuf::from).map(std::path::absolute).transpose()?.ok_or(WorkerError::NotFound("hc-bot-wrap not found"));
        }
        let configured = std::path::absolute(configured)?;
        if executable(&configured) { return Ok(configured); }
        return Err(WorkerError::NotFound("Configured hc-bot-wrap is not executable"));
    }
    find_executable_in_path("hc-bot-wrap", &path).map(PathBuf::from).map(std::path::absolute).transpose()?
        .ok_or(WorkerError::NotFound("hc-bot-wrap not found"))
}
