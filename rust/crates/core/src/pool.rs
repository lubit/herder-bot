use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use herdr_bot_protocol::PermissionMode;
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, Notify, mpsc, oneshot, watch};
use tokio::task::JoinHandle;

use crate::adapters::{
    AgyStreamParser, ClaudeStreamParser, CodexReasoningTracker, ControlCanUseToolRequest,
    FrameParser, GeminiStreamParser, MAX_GEMINI_STDIN_BYTES, ModelStreamChunk, ModelStreamRequest,
    agy_stream_args, agy_stream_json_input, as_obj, as_str, build_claude_prompt_body,
    build_follow_up_prompt_body, build_gemini_prompt, claude_stream_args, codex_tool_event,
    control_response_deny, extract_agent_message_text, gemini_stream_args, parse_control_request,
    stream_json_input,
};
use crate::effort::resolve_effective_effort;
use crate::redact::{redact_text, strip_vt};

pub const STDERR_TAIL_BYTES: usize = 4096;
pub const DEFAULT_IDLE_TTL_MS: u64 = 30 * 60 * 1000;
pub const DEFAULT_MAX_SESSIONS: usize = 8;
pub const DEFAULT_INTERRUPT_GRACE_MS: u64 = 500;
const HANDSHAKE_TIMEOUT_MS: u64 = 15_000;
const TERMINATION_GRACE_MS: u64 = 300;
const GEMINI_NATURAL_EXIT_GRACE_MS: u64 = 2_000;

/// Lightweight cloneable cancellation token built on `tokio::sync::watch`.
#[derive(Clone, Debug)]
pub struct CancelToken {
    tx: Arc<watch::Sender<bool>>,
    rx: watch::Receiver<bool>,
}

impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelToken {
    pub fn new() -> Self {
        let (tx, rx) = watch::channel(false);
        Self {
            tx: Arc::new(tx),
            rx,
        }
    }

    pub fn cancel(&self) {
        let _ = self.tx.send(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.rx.borrow()
    }

    pub async fn cancelled(&self) {
        let mut rx = self.rx.clone();
        if *rx.borrow() {
            return;
        }
        while rx.changed().await.is_ok() {
            if *rx.borrow() {
                return;
            }
        }
    }
}

#[derive(Debug, Clone)]
pub enum PersistentSpecKind {
    CodexAppServer {
        frozen_prefix: String,
    },
    ClaudeStream {
        strict_mcp: bool,
        mcp_config_path: Option<PathBuf>,
        extra_allowed_tools: Vec<String>,
        extra_args: Vec<String>,
        frozen_prefix: String,
        permission_mode: PermissionMode,
    },
    AgyStream {
        extra_args: Vec<String>,
    },
}

#[derive(Debug, Clone)]
pub struct PersistentSessionSpec {
    pub bot_id: String,
    pub provider: String,
    pub key: String,
    pub binary: String,
    pub argv_prefix: Vec<String>,
    pub launch_signature: String,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub secrets: Vec<String>,
    pub model: String,
    pub effort: String,
    pub context_epoch: i64,
    pub prefix_hash: String,
    pub mcp_config_hash: String,
    pub permission_scope_hash: String,
    pub kind: PersistentSpecKind,
}

impl PersistentSessionSpec {
    pub fn session_key(&self) -> String {
        let eff = if matches!(
            self.provider.as_str(),
            "claude" | "claude-carbon" | "agy"
        ) {
            resolve_effective_effort(&self.provider, &self.effort).applied
        } else {
            String::new()
        };
        let cwd_str = std::path::absolute(&self.cwd)
            .unwrap_or_else(|_| self.cwd.clone())
            .display()
            .to_string();
        json!([
            self.bot_id,
            self.provider,
            self.model,
            cwd_str,
            self.context_epoch,
            self.prefix_hash,
            self.mcp_config_hash,
            self.permission_scope_hash,
            self.binary,
            self.argv_prefix,
            self.launch_signature,
            eff,
            self.key,
        ])
        .to_string()
    }

    fn spawn_args(&self) -> Vec<String> {
        let mut args = self.argv_prefix.clone();
        match &self.kind {
            PersistentSpecKind::CodexAppServer { .. } => {
                args.push("app-server".to_string());
                args.push("--listen".to_string());
                args.push("stdio://".to_string());
            }
            PersistentSpecKind::ClaudeStream {
                strict_mcp,
                mcp_config_path,
                extra_allowed_tools,
                extra_args,
                frozen_prefix,
                permission_mode,
            } => {
                args.extend(claude_stream_args(
                    &self.provider,
                    &self.model,
                    frozen_prefix,
                    &self.effort,
                    *strict_mcp,
                    mcp_config_path.as_deref(),
                    extra_allowed_tools,
                    extra_args,
                    *permission_mode,
                ));
            }
            PersistentSpecKind::AgyStream { extra_args } => {
                args.extend(agy_stream_args(&self.model, &self.effort, extra_args));
            }
        }
        args
    }

    fn create_ndjson_parser(&self) -> Box<dyn FrameParser> {
        match &self.kind {
            PersistentSpecKind::ClaudeStream { .. } => Box::new(ClaudeStreamParser::new(
                self.provider.clone(),
                self.secrets.clone(),
            )),
            PersistentSpecKind::AgyStream { .. } => {
                Box::new(AgyStreamParser::new(self.secrets.clone()))
            }
            PersistentSpecKind::CodexAppServer { .. } => {
                unreachable!("CodexAppServer uses JSON-RPC, not NDJSON parser")
            }
        }
    }

    fn format_input(&self, req: &ModelStreamRequest, is_first_turn: bool) -> String {
        let body = if is_first_turn {
            build_claude_prompt_body(req)
        } else {
            build_follow_up_prompt_body(req)
        };
        match &self.kind {
            PersistentSpecKind::CodexAppServer { .. } => body,
            PersistentSpecKind::ClaudeStream { .. } => stream_json_input(&body),
            PersistentSpecKind::AgyStream { .. } => {
                if is_first_turn && !req.frozen_prefix.trim().is_empty() {
                    let combined = format!("{}\n\n{body}", req.frozen_prefix.trim());
                    agy_stream_json_input(&combined)
                } else {
                    agy_stream_json_input(&body)
                }
            }
        }
    }
}

#[derive(Debug, Default, Clone)]
struct ProcessExitState {
    exited: bool,
    exit_code: Option<i32>,
    signal: Option<i32>,
    io_error: Option<String>,
}

fn spawn_isolated_command(
    binary: &str,
    args: &[String],
    cwd: &Path,
    bot_id: &str,
    env: &BTreeMap<String, String>,
) -> std::io::Result<Child> {
    let mut cmd = Command::new(binary);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if bot_id == "main" {
        if !env.is_empty() {
            cmd.envs(env);
        }
    } else {
        cmd.env_clear();
        cmd.envs(env);
    }

    // A login shell must not inherit the daemon's controlling terminal.
    #[cfg(unix)]
    // SAFETY: The child hook only calls the async-signal-safe setsid and reads errno on failure.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    cmd.spawn()
}

/// Gracefully terminates a child and its entire Unix process group:
/// `SIGTERM(-pgid)` -> up to 300ms grace -> `SIGKILL(-pgid)` -> reaps child.
pub async fn kill_process_tree(child: &mut Child) {
    let pid = child.id();

    #[cfg(unix)]
    let pgid = pid.and_then(|p| i32::try_from(p).ok()).filter(|&p| p > 0);

    #[cfg(unix)]
    if let Some(pg) = pgid {
        // SAFETY: setsid creates an isolated process group whose ID is the child's PID.
        let rc = unsafe { libc::kill(-pg, libc::SIGTERM) };
        if rc != 0 {
            let _ = child.start_kill();
        }
    } else {
        let _ = child.start_kill();
    }

    #[cfg(not(unix))]
    {
        let _ = child.start_kill();
    }

    let deadline = Instant::now() + Duration::from_millis(TERMINATION_GRACE_MS);
    let mut leader_reaped = false;

    if let Ok(Ok(_)) = tokio::time::timeout(
        Duration::from_millis(TERMINATION_GRACE_MS),
        child.wait(),
    )
    .await
    {
        leader_reaped = true;
    }

    #[cfg(unix)]
    if let Some(pg) = pgid {
        // Leader may exit while grandchild processes in the group are still running.
        while Instant::now() < deadline {
            // SAFETY: signal 0 checks process group existence without sending a signal.
            let alive = unsafe { libc::kill(-pg, 0) } == 0
                || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // SAFETY: Force-kill any stragglers left in the isolated process group.
        unsafe {
            libc::kill(-pg, libc::SIGKILL);
        }
    }

    if !leader_reaped {
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_millis(250), child.wait()).await;
    }
}

fn parse_json_line(line: &str) -> Option<Map<String, Value>> {
    let trimmed = line.trim_start();
    if !trimmed.starts_with('{') {
        return None;
    }
    serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|v| match v {
            Value::Object(map) => Some(map),
            _ => None,
        })
}

#[derive(Debug)]
struct FrameQueue {
    rx: mpsc::UnboundedReceiver<Map<String, Value>>,
    buffered: VecDeque<Map<String, Value>>,
}

pub struct JsonLineProcess {
    #[allow(dead_code)]
    pid: Option<u32>,
    stdin: Mutex<Option<ChildStdin>>,
    frames: Mutex<FrameQueue>,
    stderr_tail: Arc<StdMutex<Vec<u8>>>,
    exit_state: Arc<StdMutex<ProcessExitState>>,
    disposed: AtomicBool,
    kill_tx: StdMutex<Option<oneshot::Sender<()>>>,
    closed_notify: Arc<Notify>,
}

impl JsonLineProcess {
    pub fn spawn(
        binary: &str,
        args: &[String],
        cwd: &Path,
        bot_id: &str,
        env: &BTreeMap<String, String>,
    ) -> Result<Arc<Self>, String> {
        let mut child = spawn_isolated_command(binary, args, cwd, bot_id, env)
            .map_err(|e| format!("spawn failed: {e}"))?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let (frame_tx, frame_rx) = mpsc::unbounded_channel::<Map<String, Value>>();
        let stderr_tail = Arc::new(StdMutex::new(Vec::new()));
        let exit_state = Arc::new(StdMutex::new(ProcessExitState::default()));
        let closed_notify = Arc::new(Notify::new());
        let (kill_tx, kill_rx) = oneshot::channel::<()>();

        if let Some(out) = stdout {
            tokio::spawn(async move {
                let mut reader = BufReader::new(out).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    if let Some(obj) = parse_json_line(&line)
                        && frame_tx.send(obj).is_err()
                    {
                        break;
                    }
                }
            });
        }

        if let Some(mut err_stream) = stderr {
            let tail_ref = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                while let Ok(n) = err_stream.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if let Ok(mut tail) = tail_ref.lock() {
                        tail.extend_from_slice(&buf[..n]);
                        if tail.len() > STDERR_TAIL_BYTES {
                            let drop_n = tail.len() - STDERR_TAIL_BYTES;
                            tail.drain(0..drop_n);
                        }
                    }
                }
            });
        }

        let exit_ref = Arc::clone(&exit_state);
        let notify_ref = Arc::clone(&closed_notify);
        tokio::spawn(async move {
            let status_opt = tokio::select! {
                res = child.wait() => res.ok(),
                _ = kill_rx => {
                    kill_process_tree(&mut child).await;
                    child.try_wait().ok().flatten()
                }
            };
            if let Ok(mut st) = exit_ref.lock() {
                st.exited = true;
                if let Some(status) = status_opt {
                    st.exit_code = status.code();
                    #[cfg(unix)]
                    {
                        use std::os::unix::process::ExitStatusExt;
                        st.signal = status.signal();
                    }
                }
            }
            notify_ref.notify_waiters();
        });

        Ok(Arc::new(Self {
            pid,
            stdin: Mutex::new(stdin),
            frames: Mutex::new(FrameQueue {
                rx: frame_rx,
                buffered: VecDeque::new(),
            }),
            stderr_tail,
            exit_state,
            disposed: AtomicBool::new(false),
            kill_tx: StdMutex::new(Some(kill_tx)),
            closed_notify,
        }))
    }

    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn is_alive(&self) -> bool {
        if self.disposed.load(Ordering::Acquire) {
            return false;
        }
        self.exit_state
            .lock()
            .map(|st| !st.exited && st.io_error.is_none())
            .unwrap_or(false)
    }

    pub fn failure(&self) -> Option<String> {
        self.exit_state
            .lock()
            .ok()
            .and_then(|st| st.io_error.clone())
    }

    pub fn exit_summary(&self) -> Option<String> {
        self.exit_state.lock().ok().and_then(|st| {
            if !st.exited {
                return None;
            }
            if let Some(sig) = st.signal {
                return Some(format!("terminated by signal {sig}"));
            }
            if let Some(code) = st.exit_code
                && code != 0
            {
                return Some(format!("exited with code {code}"));
            }
            None
        })
    }

    pub fn reset_turn_diagnostics(&self) {
        if let Ok(mut tail) = self.stderr_tail.lock() {
            tail.clear();
        }
    }

    pub fn format_error(&self, provider: &str, err: &str, secrets: &[String]) -> String {
        let base = self.failure().unwrap_or_else(|| err.to_string());
        let detail = self
            .stderr_tail
            .lock()
            .map(|buf| strip_vt(&String::from_utf8_lossy(&buf)).trim().to_string())
            .unwrap_or_default();
        let combined = if detail.is_empty() {
            base
        } else {
            format!("{base}\n{detail}")
        };
        format!("{provider}: {}", redact_text(&combined, secrets))
    }

    pub async fn write_line(&self, line: &str) -> Result<(), String> {
        if !self.is_alive() {
            return Err(self
                .failure()
                .unwrap_or_else(|| "CLI session is closed".to_string()));
        }
        let mut guard = self.stdin.lock().await;
        let Some(stdin) = guard.as_mut() else {
            return Err("CLI session stdin closed".to_string());
        };
        let mut payload = line.to_string();
        if !payload.ends_with('\n') {
            payload.push('\n');
        }
        if let Err(e) = stdin.write_all(payload.as_bytes()).await {
            let msg = format!("stdin failed: {e}");
            if let Ok(mut st) = self.exit_state.lock()
                && st.io_error.is_none()
            {
                st.io_error = Some(msg.clone());
            }
            return Err(msg);
        }
        let _ = stdin.flush().await;
        Ok(())
    }

    pub async fn drain_buffered_frames(&self) -> Vec<Map<String, Value>> {
        let mut q = self.frames.lock().await;
        let mut out: Vec<Map<String, Value>> = q.buffered.drain(..).collect();
        while let Ok(frame) = q.rx.try_recv() {
            out.push(frame);
        }
        out
    }

    pub async fn next_frame(
        &self,
        cancel: Option<&CancelToken>,
        timeout: Option<Duration>,
    ) -> Result<Option<Map<String, Value>>, FrameWaitError> {
        if cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(FrameWaitError::Cancelled);
        }
        if self.disposed.load(Ordering::Acquire) {
            return Ok(None);
        }
        let mut q = self.frames.lock().await;
        if let Some(frame) = q.buffered.pop_front() {
            return Ok(Some(frame));
        }

        let recv_fut = q.rx.recv();
        match (cancel, timeout) {
            (Some(tok), Some(dur)) => {
                tokio::select! {
                    biased;
                    _ = tok.cancelled() => Err(FrameWaitError::Cancelled),
                    _ = tokio::time::sleep(dur) => Err(FrameWaitError::TimedOut),
                    res = recv_fut => Ok(res),
                }
            }
            (Some(tok), None) => {
                tokio::select! {
                    biased;
                    _ = tok.cancelled() => Err(FrameWaitError::Cancelled),
                    res = recv_fut => Ok(res),
                }
            }
            (None, Some(dur)) => {
                tokio::select! {
                    _ = tokio::time::sleep(dur) => Err(FrameWaitError::TimedOut),
                    res = recv_fut => Ok(res),
                }
            }
            (None, None) => Ok(recv_fut.await),
        }
    }

    pub async fn closed(&self) {
        if !self.is_alive() {
            return;
        }
        let notified = self.closed_notify.notified();
        if !self.is_alive() {
            return;
        }
        notified.await;
    }

    pub async fn dispose(&self) {
        let already = self.disposed.swap(true, Ordering::AcqRel);
        // Close stdin so the child sees EOF immediately.
        {
            let mut stdin = self.stdin.lock().await;
            stdin.take();
        }
        if !already
            && let Ok(mut tx) = self.kill_tx.lock()
            && let Some(sender) = tx.take()
        {
            let _ = sender.send(());
        }
        // Wait for reaper task to finish killing & reaping the process group.
        let is_exited = || self.exit_state.lock().map(|s| s.exited).unwrap_or(true);
        if !is_exited() {
            let notified = self.closed_notify.notified();
            if !is_exited() {
                let _ = tokio::time::timeout(Duration::from_millis(1200), notified).await;
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameWaitError {
    Cancelled,
    TimedOut,
}

#[derive(Debug, Clone)]
pub enum StreamError {
    Cancelled,
    Failed(String),
}

impl std::fmt::Display for StreamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => write!(f, "turn cancelled"),
            Self::Failed(m) => write!(f, "{m}"),
        }
    }
}

type SlotEvictionHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

struct PoolEntry {
    slot: String,
    bot_id: String,
    chat_id: String,
    generation: u64,
    session_key: String,
    transient: bool,
    proc: Arc<JsonLineProcess>,
    busy: bool,
    turns_completed: usize,
    expected_history_len: usize,
    last_turn_id: Option<String>,
    seen_turn_ids: HashSet<String>,
    last_used_at: Instant,
    last_model: String,
    codex_thread_id: Option<String>,
    codex_effort_sent: bool,
    next_rpc_id: u64,
    idle_task: Option<JoinHandle<()>>,
}

impl PoolEntry {
    fn cancel_idle_timer(&mut self) {
        if let Some(handle) = self.idle_task.take() {
            handle.abort();
        }
    }
}

struct PoolInner {
    entries: HashMap<String, Arc<Mutex<PoolEntry>>>,
    next_generation: u64,
}

#[derive(Clone)]
pub struct PersistentCliPool {
    inner: Arc<Mutex<PoolInner>>,
    eviction_hook: Arc<StdMutex<Option<SlotEvictionHook>>>,
    idle_ttl: Duration,
    max_sessions: usize,
    interrupt_grace: Duration,
}

impl Default for PersistentCliPool {
    fn default() -> Self {
        Self::new(
            Duration::from_millis(DEFAULT_IDLE_TTL_MS),
            DEFAULT_MAX_SESSIONS,
            Duration::from_millis(DEFAULT_INTERRUPT_GRACE_MS),
        )
    }
}

fn slot_key(bot_id: &str, chat_id: &str, transient_turn_id: Option<&str>) -> String {
    match transient_turn_id {
        None => json!([bot_id, chat_id]).to_string(),
        Some(tid) => json!([bot_id, chat_id, tid]).to_string(),
    }
}

/// Non-blocking bridge for Claude CLI bidirectional `can_use_tool` control requests.
/// Implementations must not acquire pool entry locks or block the stdout reader loop.
pub trait ControlRequestHandler: Send + Sync {
    fn handle_control_request(
        &self,
        proc: Arc<JsonLineProcess>,
        chat_id: &str,
        turn_id: &str,
        req: ControlCanUseToolRequest,
        cancel: CancelToken,
    );

    fn on_turn_end(&self, turn_id: &str, cancelled: bool);
}

impl PersistentCliPool {
    pub fn new(idle_ttl: Duration, max_sessions: usize, interrupt_grace: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(PoolInner {
                entries: HashMap::new(),
                next_generation: 0,
            })),
            eviction_hook: Arc::new(StdMutex::new(None)),
            idle_ttl,
            max_sessions: max_sessions.max(1),
            interrupt_grace,
        }
    }

    pub fn set_eviction_hook<F>(&self, hook: F)
    where
        F: Fn(&str, &str) + Send + Sync + 'static,
    {
        let mut guard = self
            .eviction_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(Arc::new(hook));
    }

    fn notify_evicted(&self, bot_id: &str, chat_id: &str) {
        let hook = self
            .eviction_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(cb) = hook {
            cb(bot_id, chat_id);
        }
    }

    #[cfg(test)]
    pub async fn active_pid_for_chat(&self, bot_id: &str, chat_id: &str) -> Option<u32> {
        let slot = slot_key(bot_id, chat_id, None);
        let entry_arc = self.inner.lock().await.entries.get(&slot).cloned()?;
        let entry = entry_arc.lock().await;
        if entry.proc.is_alive() {
            entry.proc.pid()
        } else {
            None
        }
    }

    #[cfg(test)]
    pub async fn warm(
        &self,
        chat_id: &str,
        spec: PersistentSessionSpec,
        only_if_missing: bool,
    ) {
        self.warm_checked(chat_id, spec, only_if_missing, || true)
            .await;
    }

    /// Warms a persistent CLI slot for `chat_id`, running `is_still_current` immediately before
    /// publishing the newly spawned process into `entries`. If the epoch became stale while
    /// spawning (e.g. concurrent `/clear`), the process is disposed immediately and never published.
    pub async fn warm_checked<F>(
        &self,
        chat_id: &str,
        spec: PersistentSessionSpec,
        _only_if_missing: bool,
        is_still_current: F,
    ) -> bool
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        if !is_still_current() {
            return false;
        }
        let slot = slot_key(&spec.bot_id, chat_id, None);
        let key = spec.session_key();
        let existing_arc = self.inner.lock().await.entries.get(&slot).cloned();
        if let Some(arc) = existing_arc {
            let mut guard = arc.lock().await;
            // Only reuse an alive slot when its session_key still matches the current config/prefix.
            // Never reuse a stale-config process even when `only_if_missing` is true.
            if guard.proc.is_alive() && guard.session_key == key {
                if !guard.busy {
                    guard.last_used_at = Instant::now();
                    let generation = guard.generation;
                    drop(guard);
                    self.arm_idle_timer(&slot, generation).await;
                }
                return true;
            }
            if guard.busy {
                return false;
            }
            let generation = guard.generation;
            drop(guard);
            self.evict_matching(&slot, generation).await;
        }

        let Ok(Some(entry_arc)) = self
            .create_entry_checked(&slot, chat_id, &spec, false, &is_still_current)
            .await
        else {
            return false;
        };

        // For Codex app-server, proactively perform initialize + thread/start in background.
        if matches!(spec.kind, PersistentSpecKind::CodexAppServer { .. }) {
            let pool = self.clone();
            let slot_clone = slot.clone();
            tokio::spawn(async move {
                let mut guard = entry_arc.lock().await;
                if guard.busy || guard.codex_thread_id.is_some() || !guard.proc.is_alive() {
                    return;
                }
                let generation = guard.generation;
                if init_codex_entry(&mut guard, &spec, None).await.is_err() || !is_still_current() {
                    drop(guard);
                    pool.evict_matching(&slot_clone, generation).await;
                }
            });
        }
        true
    }

    pub async fn invalidate(&self, chat_id: &str, bot_id: &str) {
        let slot = slot_key(bot_id, chat_id, None);
        if let Some(arc) = self.inner.lock().await.entries.remove(&slot) {
            let mut guard = arc.lock().await;
            guard.cancel_idle_timer();
            let proc = Arc::clone(&guard.proc);
            let old_bot_id = guard.bot_id.clone();
            let old_chat_id = guard.chat_id.clone();
            let transient = guard.transient;
            drop(guard);
            if !transient {
                self.notify_evicted(&old_bot_id, &old_chat_id);
            }
            proc.dispose().await;
        }
    }

    pub async fn dispose_all(&self) {
        let all: Vec<Arc<Mutex<PoolEntry>>> = {
            let mut inner = self.inner.lock().await;
            inner.entries.drain().map(|(_, v)| v).collect()
        };
        for arc in all {
            let mut guard = arc.lock().await;
            guard.cancel_idle_timer();
            let proc = Arc::clone(&guard.proc);
            let old_bot_id = guard.bot_id.clone();
            let old_chat_id = guard.chat_id.clone();
            let transient = guard.transient;
            drop(guard);
            if !transient {
                self.notify_evicted(&old_bot_id, &old_chat_id);
            }
            proc.dispose().await;
        }
    }

    async fn evict_matching(&self, slot: &str, generation: u64) {
        let removed = {
            let mut inner = self.inner.lock().await;
            let should_remove = if let Some(arc) = inner.entries.get(slot) {
                arc.try_lock()
                    .map(|g| g.generation == generation)
                    .unwrap_or(false)
            } else {
                false
            };
            if should_remove {
                inner.entries.remove(slot)
            } else {
                None
            }
        };
        if let Some(arc) = removed {
            let mut guard = arc.lock().await;
            guard.cancel_idle_timer();
            let proc = Arc::clone(&guard.proc);
            let old_bot_id = guard.bot_id.clone();
            let old_chat_id = guard.chat_id.clone();
            let transient = guard.transient;
            drop(guard);
            if !transient {
                self.notify_evicted(&old_bot_id, &old_chat_id);
            }
            proc.dispose().await;
        }
    }

    async fn evict_lru_if_needed(&self) {
        let victim = {
            let inner = self.inner.lock().await;
            let mut persistent_count = 0usize;
            let mut oldest: Option<(String, u64, Instant)> = None;
            for (slot, arc) in &inner.entries {
                if let Ok(g) = arc.try_lock()
                    && !g.transient
                {
                    persistent_count += 1;
                    if !g.busy
                        && oldest
                            .as_ref()
                            .is_none_or(|(_, _, ts)| g.last_used_at < *ts)
                    {
                        oldest = Some((slot.clone(), g.generation, g.last_used_at));
                    }
                }
            }
            if persistent_count >= self.max_sessions {
                oldest.map(|(s, gen_id, _)| (s, gen_id))
            } else {
                None
            }
        };
        if let Some((slot, generation)) = victim {
            self.evict_matching(&slot, generation).await;
        }
    }

    async fn create_entry(
        &self,
        slot: &str,
        chat_id: &str,
        spec: &PersistentSessionSpec,
        transient: bool,
    ) -> Result<Arc<Mutex<PoolEntry>>, String> {
        self.create_entry_checked(slot, chat_id, spec, transient, &|| true)
            .await?
            .ok_or_else(|| "session invalidated before publish".to_string())
    }

    async fn create_entry_checked<F>(
        &self,
        slot: &str,
        chat_id: &str,
        spec: &PersistentSessionSpec,
        transient: bool,
        is_still_current: &F,
    ) -> Result<Option<Arc<Mutex<PoolEntry>>>, String>
    where
        F: Fn() -> bool,
    {
        if !transient {
            self.evict_lru_if_needed().await;
        }
        let args = spec.spawn_args();
        let proc = JsonLineProcess::spawn(&spec.binary, &args, &spec.cwd, &spec.bot_id, &spec.env)?;
        if !is_still_current() {
            proc.dispose().await;
            return Ok(None);
        }
        let generation = {
            let mut inner = self.inner.lock().await;
            inner.next_generation += 1;
            inner.next_generation
        };
        let entry = Arc::new(Mutex::new(PoolEntry {
            slot: slot.to_string(),
            bot_id: spec.bot_id.clone(),
            chat_id: chat_id.to_string(),
            generation,
            session_key: spec.session_key(),
            transient,
            proc: Arc::clone(&proc),
            busy: false,
            turns_completed: 0,
            expected_history_len: 0,
            last_turn_id: None,
            seen_turn_ids: HashSet::new(),
            last_used_at: Instant::now(),
            last_model: spec.model.clone(),
            codex_thread_id: None,
            codex_effort_sent: false,
            next_rpc_id: 1,
            idle_task: None,
        }));

        let prev = {
            let mut inner = self.inner.lock().await;
            if !is_still_current() {
                drop(inner);
                proc.dispose().await;
                return Ok(None);
            }
            inner.entries.insert(slot.to_string(), Arc::clone(&entry))
        };
        if let Some(old_arc) = prev {
            let mut old = old_arc.lock().await;
            old.cancel_idle_timer();
            let old_proc = Arc::clone(&old.proc);
            let old_bot_id = old.bot_id.clone();
            let old_chat_id = old.chat_id.clone();
            let old_transient = old.transient;
            drop(old);
            if !old_transient {
                self.notify_evicted(&old_bot_id, &old_chat_id);
            }
            old_proc.dispose().await;
        }
        if !transient {
            self.arm_idle_timer(slot, generation).await;
        }
        Ok(Some(entry))
    }

    async fn arm_idle_timer(&self, slot: &str, generation: u64) {
        if self.idle_ttl.is_zero() {
            return;
        }
        let arc = match self.inner.lock().await.entries.get(slot).cloned() {
            Some(a) => a,
            None => return,
        };
        let mut guard = arc.lock().await;
        if guard.generation != generation || guard.transient {
            return;
        }
        guard.cancel_idle_timer();
        let pool = self.clone();
        let ttl = self.idle_ttl;
        let slot_owned = slot.to_string();
        guard.idle_task = Some(tokio::spawn(async move {
            tokio::time::sleep(ttl).await;
            let should_evict = {
                let inner = pool.inner.lock().await;
                if let Some(entry_arc) = inner.entries.get(&slot_owned) {
                    entry_arc
                        .try_lock()
                        .map(|g| g.generation == generation && !g.busy)
                        .unwrap_or(false)
                } else {
                    false
                }
            };
            if should_evict {
                pool.evict_matching(&slot_owned, generation).await;
            }
        }));
    }

    /// Streams a turn through the persistent CLI pool, pushing chunks via `on_chunk`.
    #[cfg_attr(not(test), allow(dead_code))]
    pub async fn stream<F>(
        &self,
        spec: &PersistentSessionSpec,
        request: &ModelStreamRequest,
        cancel: &CancelToken,
        on_chunk: F,
    ) -> Result<(), StreamError>
    where
        F: FnMut(ModelStreamChunk),
    {
        self.stream_with_approvals(spec, request, cancel, None, on_chunk)
            .await
    }

    /// Streams a turn through the persistent CLI pool with an optional approval bridge.
    pub async fn stream_with_approvals<F>(
        &self,
        spec: &PersistentSessionSpec,
        request: &ModelStreamRequest,
        cancel: &CancelToken,
        control_handler: Option<&Arc<dyn ControlRequestHandler>>,
        mut on_chunk: F,
    ) -> Result<(), StreamError>
    where
        F: FnMut(ModelStreamChunk),
    {
        if cancel.is_cancelled() {
            return Err(StreamError::Cancelled);
        }

        let is_transient = request.turn_kind != "user";
        let slot = slot_key(
            &spec.bot_id,
            &request.chat_id,
            is_transient.then_some(request.turn_id.as_str()),
        );
        let key = spec.session_key();
        let codex_effort = if matches!(spec.kind, PersistentSpecKind::CodexAppServer { .. }) {
            resolve_effective_effort("codex", request.effort.as_deref().unwrap_or(&spec.effort))
                .applied
        } else {
            String::new()
        };

        for attempt in 0..2 {
            if cancel.is_cancelled() {
                return Err(StreamError::Cancelled);
            }

            // Inspect existing slot if persistent.
            let existing_arc = if is_transient {
                None
            } else {
                self.inner.lock().await.entries.get(&slot).cloned()
            };

            let (entry_arc, reused, state_str, reason_str) = if let Some(arc) = existing_arc {
                let guard = arc.lock().await;
                if guard.busy {
                    return Err(StreamError::Failed(format!(
                        "{}: CLI session is already running a turn",
                        spec.provider
                    )));
                }
                let alive = guard.proc.is_alive();
                let key_ok = guard.session_key == key;
                let all_history_seen = request
                    .history_turn_ids
                    .iter()
                    .all(|tid| guard.seen_turn_ids.contains(tid));
                let history_ok = guard.turns_completed == 0
                    || (all_history_seen
                        && request
                            .previous_turn_id
                            .as_deref()
                            .map(|prev| guard.last_turn_id.as_deref() == Some(prev))
                            .unwrap_or_else(|| request.history.len() == guard.expected_history_len));
                let effort_ok = !matches!(spec.kind, PersistentSpecKind::CodexAppServer { .. })
                    || !codex_effort.is_empty()
                    || !guard.codex_effort_sent;

                if alive && key_ok && history_ok && effort_ok {
                    drop(guard);
                    (arc, true, "reused", None)
                } else {
                    let reason = if !alive {
                        "process_exited"
                    } else if !key_ok {
                        "config_changed"
                    } else if !history_ok {
                        "history_diverged"
                    } else {
                        "effort_reset"
                    };
                    let old_gen = guard.generation;
                    drop(guard);
                    self.evict_matching(&slot, old_gen).await;
                    let fresh = self
                        .create_entry(&slot, &request.chat_id, spec, false)
                        .await
                        .map_err(|e| StreamError::Failed(format!("{}: {e}", spec.provider)))?;
                    (fresh, false, "restarting", Some(reason.to_string()))
                }
            } else {
                let fresh = self
                    .create_entry(&slot, &request.chat_id, spec, is_transient)
                    .await
                    .map_err(|e| StreamError::Failed(format!("{}: {e}", spec.provider)))?;
                let state = if is_transient {
                    "stateless"
                } else {
                    "cold_start"
                };
                (
                    fresh,
                    false,
                    state,
                    is_transient.then(|| "transient".to_string()),
                )
            };

            if attempt == 0 {
                on_chunk(ModelStreamChunk::SessionStatus {
                    state: state_str.to_string(),
                    reused: Some(reused),
                    reason: reason_str,
                });
            }

            let mut guard = entry_arc.lock().await;
            guard.busy = true;
            guard.cancel_idle_timer();
            guard.last_used_at = Instant::now();
            guard.proc.reset_turn_diagnostics();
            let generation = guard.generation;

            let mut submitted = false;
            let announce_ready = !reused;

            let turn_result = match &spec.kind {
                PersistentSpecKind::CodexAppServer { .. } => {
                    run_codex_turn(
                        &mut guard,
                        spec,
                        request,
                        &codex_effort,
                        announce_ready,
                        self.interrupt_grace,
                        cancel,
                        &mut submitted,
                        &mut on_chunk,
                    )
                    .await
                }
                PersistentSpecKind::ClaudeStream { .. } | PersistentSpecKind::AgyStream { .. } => {
                    run_ndjson_turn(
                        &mut guard,
                        spec,
                        request,
                        announce_ready,
                        cancel,
                        control_handler,
                        &mut submitted,
                        &mut on_chunk,
                    )
                    .await
                }
            };

            match turn_result {
                Ok(()) => {
                    if guard.turns_completed == 0 {
                        for tid in &request.history_turn_ids {
                            guard.seen_turn_ids.insert(tid.clone());
                        }
                    }
                    guard.seen_turn_ids.insert(request.turn_id.clone());
                    guard.turns_completed += 1;
                    guard.expected_history_len = request.history.len() + 2;
                    guard.last_turn_id = Some(request.turn_id.clone());
                    guard.last_used_at = Instant::now();
                    guard.busy = false;
                    let should_dispose = guard.transient || !guard.proc.is_alive();
                    drop(guard);
                    if should_dispose {
                        self.evict_matching(&slot, generation).await;
                    } else {
                        self.arm_idle_timer(&slot, generation).await;
                    }
                    return Ok(());
                }
                Err(err) => {
                    let proc_ref = Arc::clone(&guard.proc);
                    guard.busy = false;
                    let slot_owned = guard.slot.clone();
                    drop(guard);

                    // Always evict and fully reap the failed/cancelled process BEFORE returning,
                    // preventing any cancellation race (`session is already running`) on the next turn.
                    self.evict_matching(&slot_owned, generation).await;
                    proc_ref.dispose().await;

                    if matches!(err, StreamError::Cancelled) || cancel.is_cancelled() {
                        return Err(StreamError::Cancelled);
                    }
                    if reused && !submitted && attempt == 0 {
                        continue;
                    }
                    let msg = match err {
                        StreamError::Failed(m) => {
                            proc_ref.format_error(&spec.provider, &m, &spec.secrets)
                        }
                        StreamError::Cancelled => return Err(StreamError::Cancelled),
                    };
                    return Err(StreamError::Failed(msg));
                }
            }
        }

        Err(StreamError::Failed(format!(
            "{}: CLI session retry exhausted",
            spec.provider
        )))
    }
}

async fn reject_codex_server_request(proc: &JsonLineProcess, frame: &Map<String, Value>) -> bool {
    if frame.contains_key("id")
        && let Some(method) = frame.get("method").and_then(Value::as_str)
    {
        let resp = json!({
            "jsonrpc": "2.0",
            "id": frame.get("id").cloned().unwrap_or(Value::Null),
            "error": {
                "code": -32601,
                "message": format!("Interactive server request unsupported in headless Bot session: {method}")
            }
        });
        let _ = proc.write_line(&resp.to_string()).await;
        return true;
    }
    false
}

async fn codex_rpc_call(
    entry: &mut PoolEntry,
    method: &str,
    params: Value,
    cancel: Option<&CancelToken>,
) -> Result<Map<String, Value>, StreamError> {
    let id = entry.next_rpc_id;
    entry.next_rpc_id += 1;
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    entry
        .proc
        .write_line(&payload.to_string())
        .await
        .map_err(StreamError::Failed)?;

    let deadline = Instant::now() + Duration::from_millis(HANDSHAKE_TIMEOUT_MS);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(StreamError::Failed(format!(
                "codex app-server timed out during {method}"
            )));
        }
        let frame = match entry.proc.next_frame(cancel, Some(remaining)).await {
            Ok(Some(f)) => f,
            Ok(None) => {
                return Err(StreamError::Failed(entry.proc.failure().unwrap_or_else(
                    || format!("codex app-server closed during {method}"),
                )));
            }
            Err(FrameWaitError::Cancelled) => return Err(StreamError::Cancelled),
            Err(FrameWaitError::TimedOut) => {
                return Err(StreamError::Failed(format!(
                    "codex app-server timed out during {method}"
                )));
            }
        };

        if reject_codex_server_request(&entry.proc, &frame).await {
            continue;
        }
        if frame.get("id").and_then(Value::as_u64) != Some(id) {
            continue;
        }
        if let Some(err) = as_obj(frame.get("error")) {
            let msg = as_str(err.get("message"));
            return Err(StreamError::Failed(if msg.is_empty() {
                format!("{method} failed")
            } else {
                msg.to_string()
            }));
        }
        return Ok(as_obj(frame.get("result")).cloned().unwrap_or_default());
    }
}

async fn init_codex_entry(
    entry: &mut PoolEntry,
    spec: &PersistentSessionSpec,
    cancel: Option<&CancelToken>,
) -> Result<String, StreamError> {
    let frozen_prefix = match &spec.kind {
        PersistentSpecKind::CodexAppServer { frozen_prefix } => frozen_prefix.as_str(),
        _ => "",
    };

    codex_rpc_call(
        entry,
        "initialize",
        json!({ "clientInfo": { "name": "herdr-bot", "version": "0.1.0" } }),
        cancel,
    )
    .await?;

    entry
        .proc
        .write_line(
            &json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }).to_string(),
        )
        .await
        .map_err(StreamError::Failed)?;

    let model_val = if spec.model.trim().is_empty() {
        Value::Null
    } else {
        Value::String(spec.model.trim().to_string())
    };
    let started = codex_rpc_call(
        entry,
        "thread/start",
        json!({
            "cwd": spec.cwd.display().to_string(),
            "model": model_val,
            "approvalPolicy": "never",
            "sandbox": "read-only",
            "baseInstructions": frozen_prefix,
            "ephemeral": true,
        }),
        cancel,
    )
    .await?;

    let thread_id = as_str(as_obj(started.get("thread")).and_then(|t| t.get("id"))).to_string();
    if thread_id.is_empty() {
        return Err(StreamError::Failed(
            "codex app-server returned no thread id".to_string(),
        ));
    }
    entry.codex_thread_id = Some(thread_id.clone());
    let model = as_str(started.get("model"));
    if !model.is_empty() {
        entry.last_model = model.to_string();
    }
    Ok(thread_id)
}

#[allow(clippy::too_many_arguments)]
async fn run_codex_turn<F>(
    entry: &mut PoolEntry,
    spec: &PersistentSessionSpec,
    request: &ModelStreamRequest,
    effort: &str,
    announce_ready: bool,
    interrupt_grace: Duration,
    cancel: &CancelToken,
    submitted: &mut bool,
    on_chunk: &mut F,
) -> Result<(), StreamError>
where
    F: FnMut(ModelStreamChunk),
{
    let thread_id = if let Some(tid) = entry.codex_thread_id.clone() {
        tid
    } else {
        init_codex_entry(entry, spec, Some(cancel)).await?
    };

    if !entry.last_model.is_empty() {
        on_chunk(ModelStreamChunk::Meta {
            provider: "codex".to_string(),
            model: entry.last_model.clone(),
        });
    }

    // Drain any residual frames before submitting a new turn.
    for residual in entry.proc.drain_buffered_frames().await {
        let _ = reject_codex_server_request(&entry.proc, &residual).await;
    }

    let is_first_turn = entry.turns_completed == 0;
    let body = spec.format_input(request, is_first_turn);
    let turn_rpc_id = entry.next_rpc_id;
    entry.next_rpc_id += 1;

    let mut params_obj = json!({
        "threadId": thread_id,
        "input": [{ "type": "text", "text": body }],
        "summary": "concise",
    });
    if !effort.is_empty()
        && let Some(map) = params_obj.as_object_mut()
    {
        map.insert("effort".to_string(), Value::String(effort.to_string()));
        entry.codex_effort_sent = true;
    }

    let req_frame = json!({
        "jsonrpc": "2.0",
        "id": turn_rpc_id,
        "method": "turn/start",
        "params": params_obj,
    });

    *submitted = true;
    entry
        .proc
        .write_line(&req_frame.to_string())
        .await
        .map_err(StreamError::Failed)?;

    if announce_ready {
        on_chunk(ModelStreamChunk::SessionStatus {
            state: "ready".to_string(),
            reused: None,
            reason: None,
        });
    }

    let mut turn_id = String::new();
    let mut has_reply = false;
    let mut completed = false;
    let mut fallback_reply = String::new();
    let mut early_frames: VecDeque<Map<String, Value>> = VecDeque::new();
    let mut reasoning = CodexReasoningTracker::default();

    let notification_turn = |params: &Map<String, Value>| -> String {
        let direct = as_str(params.get("turnId"));
        if !direct.is_empty() {
            direct.to_string()
        } else {
            as_str(as_obj(params.get("turn")).and_then(|t| t.get("id"))).to_string()
        }
    };

    let loop_res: Result<(), StreamError> = async {
        loop {
            if cancel.is_cancelled() {
                return Err(StreamError::Cancelled);
            }
            let frame = if !turn_id.is_empty()
                && let Some(early) = early_frames.pop_front()
            {
                early
            } else {
                match entry.proc.next_frame(Some(cancel), None).await {
                    Ok(Some(f)) => f,
                    Ok(None) => break,
                    Err(FrameWaitError::Cancelled) => return Err(StreamError::Cancelled),
                    Err(FrameWaitError::TimedOut) => continue,
                }
            };

            if reject_codex_server_request(&entry.proc, &frame).await {
                continue;
            }
            if frame.get("id").and_then(Value::as_u64) == Some(turn_rpc_id) {
                if let Some(err) = as_obj(frame.get("error")) {
                    let msg = as_str(err.get("message"));
                    return Err(StreamError::Failed(if msg.is_empty() {
                        "turn/start failed".to_string()
                    } else {
                        msg.to_string()
                    }));
                }
                let tid = as_str(
                    as_obj(frame.get("result"))
                        .and_then(|r| as_obj(r.get("turn")))
                        .and_then(|t| t.get("id")),
                );
                if tid.is_empty() {
                    return Err(StreamError::Failed(
                        "codex app-server returned no turn id".to_string(),
                    ));
                }
                turn_id = tid.to_string();
                continue;
            }

            let method = as_str(frame.get("method"));
            let Some(params) = as_obj(frame.get("params")) else {
                continue;
            };
            if method.is_empty() {
                continue;
            }

            let frame_thread = {
                let a = as_str(params.get("threadId"));
                if !a.is_empty() {
                    a
                } else {
                    as_str(as_obj(params.get("thread")).and_then(|t| t.get("id")))
                }
            };
            if !frame_thread.is_empty() && frame_thread != thread_id {
                continue;
            }

            let frame_turn = notification_turn(params);
            if turn_id.is_empty() {
                if frame_thread == thread_id && !frame_turn.is_empty() {
                    early_frames.push_back(frame);
                }
                continue;
            }
            if frame_turn != turn_id {
                continue;
            }

            match method {
                "item/agentMessage/delta" => {
                    let text = as_str(params.get("delta"));
                    if !text.is_empty() {
                        has_reply = true;
                        on_chunk(ModelStreamChunk::Delta {
                            text: text.to_string(),
                        });
                    }
                }
                "item/reasoning/summaryPartAdded"
                | "item/reasoning/summaryTextDelta"
                | "item/reasoning/textDelta" => {
                    let source = if method == "item/reasoning/textDelta" {
                        "content"
                    } else {
                        "summary"
                    };
                    let idx_key = if source == "summary" {
                        "summaryIndex"
                    } else {
                        "contentIndex"
                    };
                    let idx = params.get(idx_key).and_then(Value::as_u64).unwrap_or(0) as usize;
                    let item_id = as_str(params.get("itemId"));
                    let delta_txt = as_str(params.get("delta"));
                    for chunk in reasoning.append(item_id, source, idx, delta_txt) {
                        on_chunk(chunk);
                    }
                }
                "item/started" | "item/completed" => {
                    let Some(item) = as_obj(params.get("item")) else {
                        continue;
                    };
                    let started = method == "item/started";
                    if let Some(tool_chunk) = codex_tool_event(started, item, &spec.secrets) {
                        on_chunk(tool_chunk);
                    }
                    let item_type = as_str(item.get("type"));
                    if item_type == "reasoning" {
                        if started {
                            on_chunk(ModelStreamChunk::ThinkingDelta {
                                text: String::new(),
                                source: None,
                            });
                        } else {
                            for chunk in reasoning.snapshot(item) {
                                on_chunk(chunk);
                            }
                        }
                    } else if !started
                        && matches!(item_type, "agentMessage" | "agent_message")
                        && !has_reply
                    {
                        let text = extract_agent_message_text(item);
                        if !text.is_empty() {
                            fallback_reply = text;
                        }
                    }
                }
                "error" => {
                    if params.get("willRetry").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    let err_msg = {
                        let a = as_str(as_obj(params.get("error")).and_then(|e| e.get("message")));
                        if !a.is_empty() {
                            a
                        } else {
                            let b = as_str(params.get("message"));
                            if !b.is_empty() { b } else { "reported an error" }
                        }
                    };
                    return Err(StreamError::Failed(err_msg.to_string()));
                }
                "turn/completed" => {
                    let turn_obj = as_obj(params.get("turn"));
                    let status = turn_obj.map(|t| as_str(t.get("status"))).unwrap_or("");
                    if matches!(status, "failed" | "interrupted") {
                        let err_msg = turn_obj
                            .and_then(|t| as_obj(t.get("error")))
                            .map(|e| as_str(e.get("message")))
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .unwrap_or_else(|| format!("reported an {status} turn"));
                        return Err(StreamError::Failed(err_msg));
                    }
                    if !has_reply && !fallback_reply.is_empty() {
                        has_reply = true;
                        on_chunk(ModelStreamChunk::Delta {
                            text: std::mem::take(&mut fallback_reply),
                        });
                    }
                    completed = true;
                    break;
                }
                _ => {}
            }
        }
        Ok(())
    }
    .await;

    if let Err(err) = loop_res {
        if (matches!(err, StreamError::Cancelled) || cancel.is_cancelled())
            && !turn_id.is_empty()
            && entry.proc.is_alive()
        {
            let interrupt_id = entry.next_rpc_id;
            entry.next_rpc_id += 1;
            let _ = entry
                .proc
                .write_line(
                    &json!({
                        "jsonrpc": "2.0",
                        "id": interrupt_id,
                        "method": "turn/interrupt",
                        "params": { "threadId": thread_id, "turnId": turn_id },
                    })
                    .to_string(),
                )
                .await;
            if !interrupt_grace.is_zero() {
                let deadline = Instant::now() + interrupt_grace;
                while let Some(rem) = deadline.checked_duration_since(Instant::now()) {
                    if rem.is_zero() {
                        break;
                    }
                    match entry.proc.next_frame(None, Some(rem)).await {
                        Ok(Some(frame)) => {
                            if as_str(frame.get("method")) == "turn/completed"
                                && let Some(p) = as_obj(frame.get("params"))
                                && as_str(p.get("threadId")) == thread_id
                                && notification_turn(p) == turn_id
                            {
                                break;
                            }
                        }
                        _ => break,
                    }
                }
            }
        }
        return Err(err);
    }

    if let Some(fail) = entry.proc.failure() {
        return Err(StreamError::Failed(fail));
    }
    if !completed {
        if let Some(exit_msg) = entry.proc.exit_summary() {
            return Err(StreamError::Failed(exit_msg));
        }
        return Err(StreamError::Failed(
            "codex app-server closed before completing the turn".to_string(),
        ));
    }
    if !has_reply {
        return Err(StreamError::Failed("returned no reply text".to_string()));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_ndjson_turn<F>(
    entry: &mut PoolEntry,
    spec: &PersistentSessionSpec,
    request: &ModelStreamRequest,
    announce_ready: bool,
    cancel: &CancelToken,
    control_handler: Option<&Arc<dyn ControlRequestHandler>>,
    submitted: &mut bool,
    on_chunk: &mut F,
) -> Result<(), StreamError>
where
    F: FnMut(ModelStreamChunk),
{
    let mut parser = spec.create_ndjson_parser();
    let ask_mode = matches!(
        spec.kind,
        PersistentSpecKind::ClaudeStream {
            permission_mode: PermissionMode::Ask | PermissionMode::Auto,
            ..
        }
    );

    // Consume any early init frame emitted right after prewarm spawn.
    for frame in entry.proc.drain_buffered_frames().await {
        if let Some(ctrl_req) = parse_control_request(&frame) {
            let deny = control_response_deny(
                &ctrl_req.request_id,
                "Unexpected control request during session warmup",
            );
            let _ = entry.proc.write_line(&deny).await;
            continue;
        }
        if let Ok(Some(parsed)) = parser.parse(&frame) {
            for chunk in parsed.chunks {
                if let ModelStreamChunk::Meta { model, .. } = chunk
                    && !model.is_empty()
                {
                    entry.last_model = model;
                }
            }
        }
    }

    if !entry.last_model.is_empty() {
        on_chunk(ModelStreamChunk::Meta {
            provider: spec.provider.clone(),
            model: entry.last_model.clone(),
        });
    }

    let is_first_turn = entry.turns_completed == 0;
    let input_line = spec.format_input(request, is_first_turn);
    *submitted = true;
    entry
        .proc
        .write_line(&input_line)
        .await
        .map_err(StreamError::Failed)?;

    if announce_ready {
        on_chunk(ModelStreamChunk::SessionStatus {
            state: "ready".to_string(),
            reused: None,
            reason: None,
        });
    }

    let mut has_reply = false;
    let mut completed = false;
    let mut cancelled = false;

    loop {
        if cancel.is_cancelled() {
            cancelled = true;
            break;
        }
        let frame = match entry.proc.next_frame(Some(cancel), None).await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(FrameWaitError::Cancelled) => {
                cancelled = true;
                break;
            }
            Err(FrameWaitError::TimedOut) => continue,
        };
        if let Some(ctrl_req) = parse_control_request(&frame) {
            if ask_mode && let Some(handler) = control_handler {
                handler.handle_control_request(
                    Arc::clone(&entry.proc),
                    &request.chat_id,
                    &request.turn_id,
                    ctrl_req,
                    cancel.clone(),
                );
            } else {
                let deny = control_response_deny(
                    &ctrl_req.request_id,
                    "Interactive tool approval is disabled",
                );
                let _ = entry.proc.write_line(&deny).await;
            }
            continue;
        }
        let Some(parsed) = parser.parse(&frame).map_err(|err| {
            if let Some(handler) = control_handler {
                handler.on_turn_end(&request.turn_id, false);
            }
            StreamError::Failed(err)
        })? else {
            continue;
        };
        for chunk in parsed.chunks {
            if let ModelStreamChunk::Delta { ref text } = chunk
                && !text.is_empty()
            {
                has_reply = true;
            }
            if let ModelStreamChunk::Meta { ref model, .. } = chunk
                && !model.is_empty()
                && model == &entry.last_model
            {
                continue;
            }
            on_chunk(chunk);
        }
        if parsed.completed {
            completed = true;
            break;
        }
    }

    if let Some(handler) = control_handler {
        handler.on_turn_end(&request.turn_id, cancelled || cancel.is_cancelled());
    }
    if cancelled || cancel.is_cancelled() {
        return Err(StreamError::Cancelled);
    }
    if let Some(fail) = entry.proc.failure() {
        return Err(StreamError::Failed(fail));
    }
    if !completed {
        if let Some(exit_msg) = entry.proc.exit_summary() {
            return Err(StreamError::Failed(exit_msg));
        }
        return Err(StreamError::Failed(
            "session closed before completing the turn".to_string(),
        ));
    }
    if !has_reply {
        return Err(StreamError::Failed("returned no reply text".to_string()));
    }
    Ok(())
}

/// Runs a one-shot Gemini CLI invocation (`gemini -p "" -o stream-json --approval-mode plan --skip-trust`).
#[allow(clippy::too_many_arguments)]
pub async fn run_gemini_oneshot<F>(
    binary: &str,
    argv_prefix: &[String],
    model: &str,
    extra_args: &[String],
    cwd: &Path,
    bot_id: &str,
    env: &BTreeMap<String, String>,
    secrets: &[String],
    request: &ModelStreamRequest,
    cancel: &CancelToken,
    mut on_chunk: F,
) -> Result<(), StreamError>
where
    F: FnMut(ModelStreamChunk),
{
    if cancel.is_cancelled() {
        return Err(StreamError::Cancelled);
    }

    on_chunk(ModelStreamChunk::SessionStatus {
        state: "stateless".to_string(),
        reused: Some(false),
        reason: Some("oneshot".to_string()),
    });

    let mut args = argv_prefix.to_vec();
    args.extend(gemini_stream_args(model, extra_args));

    let mut child = spawn_isolated_command(binary, &args, cwd, bot_id, env)
        .map_err(|e| StreamError::Failed(format!("gemini: spawn failed: {e}")))?;

    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_tail = Arc::new(StdMutex::new(Vec::new()));
    if let Some(mut err_stream) = stderr {
        let tail_ref = Arc::clone(&stderr_tail);
        tokio::spawn(async move {
            let mut buf = [0u8; 1024];
            while let Ok(n) = err_stream.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                if let Ok(mut tail) = tail_ref.lock() {
                    tail.extend_from_slice(&buf[..n]);
                    if tail.len() > STDERR_TAIL_BYTES {
                        let drop_n = tail.len() - STDERR_TAIL_BYTES;
                        tail.drain(0..drop_n);
                    }
                }
            }
        });
    }

    let prompt = build_gemini_prompt(request, MAX_GEMINI_STDIN_BYTES);
    if let Some(mut s) = stdin.take() {
        let write_res = async {
            s.write_all(prompt.as_bytes()).await?;
            s.shutdown().await
        }
        .await;
        if let Err(e) = write_res {
            kill_process_tree(&mut child).await;
            return Err(StreamError::Failed(format!("gemini: stdin failed: {e}")));
        }
    }

    let mut parser = GeminiStreamParser::new(secrets.to_vec());
    let mut has_reply = false;
    let mut completed = false;
    let mut stream_err: Option<StreamError> = None;

    if let Some(out) = stdout {
        let mut lines = BufReader::new(out).lines();
        loop {
            let next_line = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    stream_err = Some(StreamError::Cancelled);
                    break;
                }
                res = lines.next_line() => res,
            };
            match next_line {
                Ok(Some(line)) => {
                    let Some(frame) = parse_json_line(&line) else {
                        continue;
                    };
                    match parser.parse(&frame) {
                        Ok(Some(parsed)) => {
                            for chunk in parsed.chunks {
                                if let ModelStreamChunk::Delta { ref text } = chunk
                                    && !text.is_empty()
                                {
                                    has_reply = true;
                                }
                                on_chunk(chunk);
                            }
                            if parsed.completed {
                                completed = true;
                                break;
                            }
                        }
                        Ok(None) => {}
                        Err(e) => {
                            stream_err = Some(StreamError::Failed(e));
                            break;
                        }
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    stream_err = Some(StreamError::Failed(format!("stdout failed: {e}")));
                    break;
                }
            }
        }
    }

    if let Some(err) = stream_err {
        kill_process_tree(&mut child).await;
        return match err {
            StreamError::Cancelled => Err(StreamError::Cancelled),
            StreamError::Failed(m) => {
                let detail = stderr_tail
                    .lock()
                    .map(|b| strip_vt(&String::from_utf8_lossy(&b)).trim().to_string())
                    .unwrap_or_default();
                let combined = if detail.is_empty() {
                    m
                } else {
                    format!("{m}\n{detail}")
                };
                Err(StreamError::Failed(format!(
                    "gemini: {}",
                    redact_text(&combined, secrets)
                )))
            }
        };
    }

    // Wait up to 2s for natural exit after completion, then force-terminate process group.
    let status = match tokio::time::timeout(
        Duration::from_millis(GEMINI_NATURAL_EXIT_GRACE_MS),
        child.wait(),
    )
    .await
    {
        Ok(Ok(st)) => Some(st),
        _ => {
            kill_process_tree(&mut child).await;
            child.try_wait().ok().flatten()
        }
    };

    if !completed
        && let Some(st) = status
        && !st.success()
    {
        let detail = stderr_tail
            .lock()
            .map(|b| strip_vt(&String::from_utf8_lossy(&b)).trim().to_string())
            .unwrap_or_default();
        let base = format!("exited with status {st}");
        let combined = if detail.is_empty() {
            base
        } else {
            format!("{base}\n{detail}")
        };
        return Err(StreamError::Failed(format!(
            "gemini: {}",
            redact_text(&combined, secrets)
        )));
    }

    if !has_reply {
        return Err(StreamError::Failed(
            "gemini: returned no reply text".to_string(),
        ));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use uuid::Uuid;

    fn write_exec_script(name: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("herdr-pool-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, body).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn mock_codex_script() -> PathBuf {
        // Pure sh + python3 mock codex app-server that:
        // - handles initialize, thread/start, turn/start, turn/interrupt
        // - emits reasoning item/started + summaryTextDelta + item/completed (with duplicate prefix)
        // - emits commandExecution tool_event
        // - replies with "pid=<PID> turn=<N>"
        // - sleeps on prompt containing "SLOW_TURN" so cancel can test interrupt + immediate next turn
        let script = r#"#!/usr/bin/env python3
import json, os, sys, time

pid = os.getpid()
turn_no = 0
thread_id = f"thr_{pid}"

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method", "")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"serverInfo": {"name": "mock-codex"}}}) + "\n")
        sys.stdout.flush()
    elif method == "initialized":
        continue
    elif method == "thread/start":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"thread": {"id": thread_id}, "model": "mock-codex-1"}}) + "\n")
        sys.stdout.flush()
    elif method == "turn/start":
        turn_no += 1
        tid = f"cturn_{turn_no}"
        inp = ""
        for item in params.get("input") or []:
            inp += item.get("text", "")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"turn": {"id": tid}}}) + "\n")
        sys.stdout.flush()

        if "SLOW_TURN" in inp:
            # Wait for interrupt or sleep long enough to be cancelled.
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/started", "params": {"threadId": thread_id, "turnId": tid, "item": {"id": "r_slow", "type": "reasoning"}}}) + "\n")
            sys.stdout.flush()
            time.sleep(5)
            continue

        # Emit reasoning started + summary delta + completed (overlapping snapshot to test dedup)
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/started", "params": {"threadId": thread_id, "turnId": tid, "item": {"id": f"r_{turn_no}", "type": "reasoning"}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/reasoning/summaryTextDelta", "params": {"threadId": thread_id, "turnId": tid, "itemId": f"r_{turn_no}", "summaryIndex": 0, "delta": "Inspecting "}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/completed", "params": {"threadId": thread_id, "turnId": tid, "item": {"id": f"r_{turn_no}", "type": "reasoning", "summary": ["Inspecting repo"]}}}) + "\n")
        # Emit commandExecution tool_event
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/started", "params": {"threadId": thread_id, "turnId": tid, "item": {"id": f"cmd_{turn_no}", "type": "commandExecution", "command": ["git", "status"], "status": "in_progress"}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/completed", "params": {"threadId": thread_id, "turnId": tid, "item": {"id": f"cmd_{turn_no}", "type": "commandExecution", "command": ["git", "status"], "status": "completed", "exitCode": 0}}}) + "\n")
        # Emit delta + turn/completed
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"threadId": thread_id, "turnId": tid, "delta": f"pid={pid} turn={turn_no}"}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": thread_id, "turnId": tid, "turn": {"id": tid, "status": "completed"}}}) + "\n")
        sys.stdout.flush()
    elif method == "turn/interrupt":
        tid = params.get("turnId", "")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": thread_id, "turnId": tid, "turn": {"id": tid, "status": "interrupted"}}}) + "\n")
        sys.stdout.flush()
"#;
        write_exec_script("mock-codex.py", script)
    }

    fn make_codex_spec(binary: &Path) -> PersistentSessionSpec {
        PersistentSessionSpec {
            bot_id: "main".to_string(),
            provider: "codex".to_string(),
            key: "test".to_string(),
            binary: binary.display().to_string(),
            argv_prefix: vec![],
            launch_signature: "mock-codex-sig".to_string(),
            cwd: std::env::temp_dir(),
            env: BTreeMap::new(),
            secrets: vec![],
            model: "mock-codex-1".to_string(),
            effort: String::new(),
            context_epoch: 1,
            prefix_hash: "p1".to_string(),
            mcp_config_hash: String::new(),
            permission_scope_hash: String::new(),
            kind: PersistentSpecKind::CodexAppServer {
                frozen_prefix: "You are a helpful test bot.".to_string(),
            },
        }
    }

    #[tokio::test]
    async fn persistent_pool_reuses_same_pid_for_24_consecutive_turns_and_dedups_reasoning() {
        let bin = mock_codex_script();
        let spec = make_codex_spec(&bin);
        let pool = PersistentCliPool::default();

        let mut first_pid: Option<u32> = None;
        let mut prev_turn_id: Option<String> = None;
        let mut history = Vec::new();

        for i in 1..=24usize {
            let turn_id = format!("turn_{i}");
            // Simulate sliding window capped at 20 turns (40 messages) starting at turn 21!
            let windowed_history = if history.len() > 40 {
                history[history.len() - 40..].to_vec()
            } else {
                history.clone()
            };
            let req = ModelStreamRequest {
                chat_id: "chat-24".to_string(),
                turn_id: turn_id.clone(),
                turn_kind: "user".to_string(),
                frozen_prefix: "You are a helpful test bot.".to_string(),
                frozen_prefix_hash: "p1".to_string(),
                dynamic_context: String::new(),
                history: windowed_history,
                history_turn_ids: Vec::new(),
                previous_turn_id: prev_turn_id.clone(),
                user_text: format!("turn {i}"),
                effort: None,
            };

            let cancel = CancelToken::new();
            let mut reply = String::new();
            let mut thinking = String::new();
            let mut session_reused: Option<bool> = None;
            let mut saw_cmd_exec = false;

            pool.stream(&spec, &req, &cancel, |chunk| match chunk {
                ModelStreamChunk::Delta { text } => reply.push_str(&text),
                ModelStreamChunk::ThinkingDelta { text, .. } => thinking.push_str(&text),
                ModelStreamChunk::SessionStatus { reused, .. } => {
                    if reused.is_some() {
                        session_reused = reused;
                    }
                }
                ModelStreamChunk::ToolEvent(ev) => {
                    if ev.tool_kind.as_deref() == Some("command_execution") {
                        saw_cmd_exec = true;
                    }
                }
                _ => {}
            })
            .await
            .expect("turn should succeed");

            let pid = pool
                .active_pid_for_chat("main", "chat-24")
                .await
                .expect("pid should stay alive");
            if let Some(expected_pid) = first_pid {
                assert_eq!(pid, expected_pid, "turn {i} must reuse the same PID");
                assert_eq!(session_reused, Some(true), "turn {i} must report reused");
            } else {
                first_pid = Some(pid);
                assert_eq!(session_reused, Some(false), "turn 1 is cold_start");
            }

            assert!(saw_cmd_exec, "must tag commandExecution as command_execution");
            // Reasoning dedup: "Inspecting " + "repo" (NOT "Inspecting Inspecting repo")
            assert_eq!(thinking, "Inspecting repo");
            assert!(reply.contains(&format!("turn={i}")), "got reply {reply}");

            history.push(crate::db::ConversationMessage {
                role: "user".to_string(),
                content: format!("turn {i}"),
            });
            history.push(crate::db::ConversationMessage {
                role: "assistant".to_string(),
                content: reply,
            });
            prev_turn_id = Some(turn_id);
        }

        // Transient run_summary turn MUST NOT evict the warm user PID!
        let summary_req = ModelStreamRequest {
            chat_id: "chat-24".to_string(),
            turn_id: "turn_summary_1".to_string(),
            turn_kind: "run_summary".to_string(),
            frozen_prefix: "You are a helpful test bot.".to_string(),
            frozen_prefix_hash: "p1".to_string(),
            dynamic_context: String::new(),
            history: vec![],
            history_turn_ids: vec![],
            previous_turn_id: None,
            user_text: "summarize".to_string(),
            effort: None,
        };
        let cancel = CancelToken::new();
        pool.stream(&spec, &summary_req, &cancel, |_| {})
            .await
            .unwrap();
        assert_eq!(pool.active_pid_for_chat("main", "chat-24").await, first_pid);

        pool.invalidate("chat-24", "main").await;
        assert!(pool.active_pid_for_chat("main", "chat-24").await.is_none());

        pool.dispose_all().await;
        let _ = fs::remove_dir_all(bin.parent().unwrap());
    }

    #[tokio::test]
    async fn cancel_then_immediate_next_turn_has_no_session_already_running_conflict() {
        let bin = mock_codex_script();
        let spec = make_codex_spec(&bin);
        let pool = PersistentCliPool::new(
            Duration::from_secs(60),
            8,
            Duration::from_millis(120),
        );

        let slow_req = ModelStreamRequest {
            chat_id: "chat-cancel".to_string(),
            turn_id: "t_slow".to_string(),
            turn_kind: "user".to_string(),
            frozen_prefix: "prefix".to_string(),
            frozen_prefix_hash: "p1".to_string(),
            dynamic_context: String::new(),
            history: vec![],
            history_turn_ids: vec![],
            previous_turn_id: None,
            user_text: "SLOW_TURN".to_string(),
            effort: None,
        };

        let cancel = CancelToken::new();
        let cancel_clone = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            cancel_clone.cancel();
        });

        let err = pool
            .stream(&spec, &slow_req, &cancel, |_| {})
            .await
            .unwrap_err();
        assert!(matches!(err, StreamError::Cancelled));

        // Immediately start the next turn — must NOT error with "session is already running"!
        let next_req = ModelStreamRequest {
            chat_id: "chat-cancel".to_string(),
            turn_id: "t_next".to_string(),
            turn_kind: "user".to_string(),
            frozen_prefix: "prefix".to_string(),
            frozen_prefix_hash: "p1".to_string(),
            dynamic_context: String::new(),
            history: vec![],
            history_turn_ids: vec![],
            previous_turn_id: None,
            user_text: "hello after cancel".to_string(),
            effort: None,
        };
        let next_cancel = CancelToken::new();
        let mut reply = String::new();
        pool.stream(&spec, &next_req, &next_cancel, |chunk| {
            if let ModelStreamChunk::Delta { text } = chunk {
                reply.push_str(&text);
            }
        })
        .await
        .expect("immediate turn after cancel must succeed");
        assert!(reply.contains("turn=1"));

        pool.dispose_all().await;
        let _ = fs::remove_dir_all(bin.parent().unwrap());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cli_process_starts_new_session_and_kills_entire_group() {
        // Reap the grandchild before exiting so the check also works when PID 1 does not reap orphans.
        let script = r#"
trap 'wait "$grandchild"; exit' TERM
/bin/sleep 30 >/dev/null 2>&1 &
grandchild=$!
printf '%s\n' "$grandchild"
wait "$grandchild"
"#;
        let mut child = spawn_isolated_command(
            "/bin/sh",
            &["-c".to_string(), script.to_string()],
            &std::env::temp_dir(),
            "main",
            &BTreeMap::new(),
        )
        .unwrap();
        let pid = libc::pid_t::try_from(child.id().expect("child pid")).unwrap();
        // SAFETY: These syscalls read the child's session and process group IDs.
        let (sid, pgid) = unsafe { (libc::getsid(pid), libc::getpgid(pid)) };

        let stdout = child.stdout.take().expect("stdout piped");
        let mut lines = BufReader::new(stdout).lines();
        let line = tokio::time::timeout(Duration::from_secs(2), lines.next_line()).await;
        kill_process_tree(&mut child).await;

        let line = line
            .expect("timed out waiting for grandchild pid")
            .expect("read stdout")
            .expect("grandchild pid line");
        let gpid: libc::pid_t = line.trim().parse().expect("valid numeric grandchild pid");
        assert!(gpid > 0);
        assert_eq!(sid, pid, "child must lead its own session");
        assert_eq!(pgid, pid, "child must lead its own process group");
        assert!(child.id().is_none(), "session leader must be reaped");
        // SAFETY: signal 0 checks if the grandchild PID is still alive.
        let rc = unsafe { libc::kill(gpid, 0) };
        let errno = std::io::Error::last_os_error().raw_os_error();
        assert_eq!(
            (rc, errno),
            (-1, Some(libc::ESRCH)),
            "grandchild process {gpid} must be gone"
        );
    }

    #[tokio::test]
    async fn warm_with_only_if_missing_replaces_stale_session_key() {
        let bin = mock_codex_script();
        let spec_v1 = make_codex_spec(&bin);
        let mut spec_v2 = make_codex_spec(&bin);
        spec_v2.prefix_hash = "p2_after_clear".to_string();
        spec_v2.model = "mock-codex-2".to_string();

        let pool = PersistentCliPool::default();
        pool.warm("chat-warm", spec_v1.clone(), true).await;
        let pid_v1 = pool
            .active_pid_for_chat("main", "chat-warm")
            .await
            .expect("warm should spawn v1 pid");

        // Same session_key with only_if_missing=true reuses PID.
        pool.warm("chat-warm", spec_v1, true).await;
        assert_eq!(pool.active_pid_for_chat("main", "chat-warm").await, Some(pid_v1));

        // Stale session_key with only_if_missing=true MUST evict and respawn a new PID.
        pool.warm("chat-warm", spec_v2, true).await;
        let pid_v2 = pool
            .active_pid_for_chat("main", "chat-warm")
            .await
            .expect("warm should respawn v2 pid");
        assert_ne!(pid_v1, pid_v2, "stale session_key must not reuse old process");

        pool.invalidate("chat-warm", "main").await;
        assert!(pool.active_pid_for_chat("main", "chat-warm").await.is_none());

        // warm_checked with stale predicate MUST dispose process and NOT publish into entries.
        let published = pool
            .warm_checked("chat-warm", make_codex_spec(&bin), true, || false)
            .await;
        assert!(!published);
        assert!(pool.active_pid_for_chat("main", "chat-warm").await.is_none());

        pool.dispose_all().await;
        let _ = fs::remove_dir_all(bin.parent().unwrap());
    }

    #[tokio::test]
    async fn late_run_summary_with_older_rowid_forces_hot_slot_restart() {
        let bin = mock_codex_script();
        let spec = make_codex_spec(&bin);
        let pool = PersistentCliPool::default();

        // Turn 1 (`t1`) then Turn 2 (`t3`) run cleanly on the same warm PID.
        let req1 = ModelStreamRequest {
            chat_id: "chat-late-summary".into(),
            turn_id: "t1".into(),
            turn_kind: "user".into(),
            frozen_prefix: "p".into(),
            frozen_prefix_hash: "p1".into(),
            dynamic_context: String::new(),
            history: vec![],
            history_turn_ids: vec![],
            previous_turn_id: None,
            user_text: "first".into(),
            effort: None,
        };
        pool.stream(&spec, &req1, &CancelToken::new(), |_| {})
            .await
            .unwrap();
        let pid1 = pool
            .active_pid_for_chat("main", "chat-late-summary")
            .await
            .unwrap();

        let req2 = ModelStreamRequest {
            chat_id: "chat-late-summary".into(),
            turn_id: "t3".into(),
            turn_kind: "user".into(),
            frozen_prefix: "p".into(),
            frozen_prefix_hash: "p1".into(),
            dynamic_context: String::new(),
            history: vec![
                crate::db::ConversationMessage {
                    role: "user".into(),
                    content: "first".into(),
                },
                crate::db::ConversationMessage {
                    role: "assistant".into(),
                    content: "reply1".into(),
                },
            ],
            history_turn_ids: vec!["t1".into()],
            previous_turn_id: Some("t1".into()),
            user_text: "second".into(),
            effort: None,
        };
        let mut reused2 = None;
        pool.stream(&spec, &req2, &CancelToken::new(), |c| {
            if let ModelStreamChunk::SessionStatus { reused: Some(r), .. } = c {
                reused2 = Some(r);
            }
        })
        .await
        .unwrap();
        assert_eq!(reused2, Some(true));
        assert_eq!(
            pool.active_pid_for_chat("main", "chat-late-summary").await,
            Some(pid1)
        );

        // Now a late `run_summary` (`t2`, older rowid between `t1` and `t3`) finishes!
        // `previous_turn_id` is STILL `Some("t3")`, but `history_turn_ids` now contains `"t2"`.
        let req3 = ModelStreamRequest {
            chat_id: "chat-late-summary".into(),
            turn_id: "t4".into(),
            turn_kind: "user".into(),
            frozen_prefix: "p".into(),
            frozen_prefix_hash: "p1".into(),
            dynamic_context: String::new(),
            history: vec![
                crate::db::ConversationMessage {
                    role: "user".into(),
                    content: "first".into(),
                },
                crate::db::ConversationMessage {
                    role: "assistant".into(),
                    content: "reply1".into(),
                },
                crate::db::ConversationMessage {
                    role: "assistant".into(),
                    content: "[Run Summary]\nlate worker done".into(),
                },
                crate::db::ConversationMessage {
                    role: "user".into(),
                    content: "second".into(),
                },
                crate::db::ConversationMessage {
                    role: "assistant".into(),
                    content: "reply2".into(),
                },
            ],
            history_turn_ids: vec!["t1".into(), "t2".into(), "t3".into()],
            previous_turn_id: Some("t3".into()),
            user_text: "third".into(),
            effort: None,
        };
        let mut reused3 = None;
        let mut reason3 = None;
        pool.stream(&spec, &req3, &CancelToken::new(), |c| {
            if let ModelStreamChunk::SessionStatus { reused, reason, .. } = c {
                if reused.is_some() {
                    reused3 = reused;
                }
                if reason.is_some() {
                    reason3 = reason;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(reused3, Some(false), "late run_summary must force session restart");
        assert_eq!(reason3.as_deref(), Some("history_diverged"));
        let pid3 = pool
            .active_pid_for_chat("main", "chat-late-summary")
            .await
            .unwrap();
        assert_ne!(pid3, pid1);

        pool.dispose_all().await;
        let _ = fs::remove_dir_all(bin.parent().unwrap());
    }

    #[tokio::test]
    async fn eviction_hook_fires_on_scope_change_idle_ttl_and_invalidate() {
        let bin = mock_codex_script();
        let mut spec_v1 = make_codex_spec(&bin);
        spec_v1.provider = "claude".to_string();
        spec_v1.kind = PersistentSpecKind::ClaudeStream {
            strict_mcp: false,
            mcp_config_path: None,
            extra_allowed_tools: Vec::new(),
            extra_args: Vec::new(),
            frozen_prefix: String::new(),
            permission_mode: PermissionMode::Ask,
        };
        let mut spec_v2 = spec_v1.clone();
        spec_v2.permission_scope_hash = "scope-ask-v2".to_string();

        let events: Arc<StdMutex<Vec<(String, String)>>> = Arc::new(StdMutex::new(Vec::new()));
        let recorded = Arc::clone(&events);
        let pool = PersistentCliPool::new(Duration::from_millis(120), 4, Duration::from_millis(200));
        pool.set_eviction_hook(move |bot_id, chat_id| {
            recorded
                .lock()
                .unwrap()
                .push((bot_id.to_string(), chat_id.to_string()));
        });

        // Normal warm + reuse must NOT fire eviction hook.
        pool.warm("chat-evict", spec_v1.clone(), true).await;
        pool.warm("chat-evict", spec_v1.clone(), true).await;
        assert!(events.lock().unwrap().is_empty());

        // permission_scope_hash change evicts old slot and fires hook.
        pool.warm("chat-evict", spec_v2, true).await;
        assert_eq!(
            *events.lock().unwrap(),
            vec![("main".to_string(), "chat-evict".to_string())]
        );

        // Idle TTL expiration evicts slot and fires hook.
        let deadline = Instant::now() + Duration::from_secs(2);
        while events.lock().unwrap().len() < 2 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(events.lock().unwrap().len(), 2);

        // Explicit invalidate evicts slot and fires hook.
        pool.warm("chat-evict-2", spec_v1, true).await;
        pool.invalidate("chat-evict-2", "main").await;
        assert_eq!(
            events.lock().unwrap().last().cloned(),
            Some(("main".to_string(), "chat-evict-2".to_string()))
        );

        pool.dispose_all().await;
        let _ = fs::remove_dir_all(bin.parent().unwrap());
    }
}
