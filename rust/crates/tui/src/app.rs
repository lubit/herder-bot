use std::collections::VecDeque;
use std::future::Future;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use herdr_bot_protocol::{
    ApprovalDecision, BoardBotEntry, CancelChatRequest, ChatEventRecord, DaemonClient,
    DecideApprovalRequest, DeltaPayload, EndpointFile, ModelSelection, SendChatRequest,
    SeqDeduplicator, ToolApprovalRequestPayload, ToolApprovalResolvedPayload, TurnDonePayload,
    WsConnectionState, WsHandle, WsMessage, spawn_ws_client,
};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, interval};
use uuid::Uuid;

use crate::TerminalGuard;
use crate::commands::{
    AsyncEventRoute, CLEAR_CONTEXT_NOTICE, CLEAR_IN_PROGRESS_MSG, CommandContext, CommandOutcome,
    execute_slash_command, extract_terminal_candidates, format_history_turns, format_status_header,
    last_reply_md_from_turns, load_projects_candidates, normalize_provider, parse_edit_command,
    parse_files_command, prepare_copy_command, route_async_event,
};
use crate::editor::{ActiveCompletion, CompletionSources, InputEditor};
use crate::files::{
    EditTarget, ExternalEditorError, FileChooserError, FileChooserResult, FileIndex,
    FilePickerRequest, format_selected_paths, resolve_edit_target, resolve_start_dir,
    run_draft_editor, run_external_file_editor, run_yazi_chooser, scan_workspace,
};
use crate::inline_term::InlineTerminal;
use crate::live_region::{
    ActiveTurnRenderer, format_approval_resolved_line, render_approval_card,
};
use crate::text::{
    Palette, display_width, osc_7501, single_line, truncate_display_width, turn_separator_lines,
    wrap_styled_line,
};
use crate::thinking::ThinkingMode;

const INPUT_TICK: Duration = Duration::from_millis(16);
const MAX_INPUT_EVENTS_PER_TICK: usize = 32;
const SPINNER_TICK: Duration = Duration::from_millis(80);
const POLL_FALLBACK_TICK: Duration = Duration::from_millis(200);
const CTRL_C_EXIT_WINDOW: Duration = Duration::from_secs(3);
const FILE_INDEX_TTL: Duration = Duration::from_secs(15);

pub struct AppConfig {
    pub chat_id: String,
    pub repo_slug: String,
    pub cwd: PathBuf,
    pub state_dir: PathBuf,
    pub config_dir: PathBuf,
    pub explicit_provider: Option<String>,
    pub explicit_model: Option<String>,
    pub palette: Palette,
    pub poll_tty_size: bool,
}

fn current_tty_size(poll_tty_size: bool) -> Option<(u16, u16)> {
    if !poll_tty_size {
        return None;
    }
    crossterm::terminal::size()
        .ok()
        .filter(|&(w, h)| w >= 2 && h >= 2)
}

fn live_width<W: Write>(term: &InlineTerminal<W>, poll_tty_size: bool) -> usize {
    usize::from(
        current_tty_size(poll_tty_size)
            .map(|(w, _)| w)
            .unwrap_or_else(|| term.size().0),
    )
}

struct ActiveTurn {
    client_msg_id: String,
    turn_id: Option<String>,
    renderer: ActiveTurnRenderer,
    cancelling: bool,
    reply_buf: String,
}

#[derive(Default)]
struct KeyAction {
    started_turn: bool,
    osc52_seq: Option<String>,
    clear_screen_redraw_header: bool,
    external_tty: Option<ExternalTtyRequest>,
}

fn find_bot_entry<'a>(bots: &'a [BoardBotEntry], bot_id: &str) -> Option<&'a BoardBotEntry> {
    bots.iter()
        .find(|entry| entry.id == bot_id)
        .or_else(|| bots.first())
}

fn normalize_thread_scope_repo(scope_repo: Option<&str>) -> Option<String> {
    scope_repo
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn resolve_display_repo_slug(
    thread_scope_repo: Option<&str>,
    fallback_repo_slug: &str,
) -> String {
    normalize_thread_scope_repo(thread_scope_repo)
        .unwrap_or_else(|| fallback_repo_slug.to_string())
}

fn build_send_chat_request(
    chat_id: &str,
    client_msg_id: String,
    text: &str,
    thread_scope_repo: Option<&str>,
    explicit_provider: &Option<String>,
    explicit_model: &Option<String>,
) -> SendChatRequest {
    SendChatRequest {
        chat_id: chat_id.to_string(),
        client_msg_id,
        text: text.to_string(),
        channel: "herdr_local".to_string(),
        scope_repo: normalize_thread_scope_repo(thread_scope_repo),
        provider: explicit_provider.clone(),
        model: explicit_model.clone(),
        effort: None,
    }
}

fn is_thread_transition_command(trimmed: &str) -> bool {
    matches!(
        trimmed.split_whitespace().next(),
        Some("/switch" | "/home" | "/new" | "/clear")
    )
}

fn should_accept_ws_event(
    event_gen: u64,
    active_gen: u64,
    event: &ChatEventRecord,
    active_chat_id: &str,
    min_event_seq: u64,
) -> bool {
    event_gen == active_gen
        && (event.chat_id.is_empty() || event.chat_id == active_chat_id)
        && event.seq > min_event_seq
}

#[allow(clippy::too_many_arguments)]
fn drain_stale_ws_messages(
    ws_rx: &mut mpsc::UnboundedReceiver<WsMessage>,
    ws_state: &mut WsConnectionState,
    client: &mut DaemonClient,
    active_model: &mut ModelSelection,
    active_chat_id: &str,
    active_gen: u64,
    min_event_seq: u64,
) -> Vec<ChatEventRecord> {
    let mut kept_events = Vec::new();
    while let Ok(msg) = ws_rx.try_recv() {
        match msg {
            WsMessage::State(st) => {
                *ws_state = st;
            }
            WsMessage::EndpointUpdated(new_ep) => {
                if let Ok(new_client) = DaemonClient::new(new_ep) {
                    *client = new_client;
                }
            }
            WsMessage::ModelSync {
                chat_id: synced_chat,
                active,
            } => {
                if synced_chat.as_deref() == Some(active_chat_id) {
                    *active_model = active;
                }
            }
            WsMessage::Event { generation, event } => {
                if should_accept_ws_event(
                    generation,
                    active_gen,
                    &event,
                    active_chat_id,
                    min_event_seq,
                ) {
                    kept_events.push(event);
                }
            }
        }
    }
    kept_events
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OscStatus {
    Idle,
    Working,
    Blocked,
}

impl OscStatus {
    fn as_str(self) -> &'static str {
        match self {
            OscStatus::Idle => "idle",
            OscStatus::Working => "working",
            OscStatus::Blocked => "blocked",
        }
    }
}

fn compute_osc_status(has_active_turn: bool, has_pending_approval: bool) -> OscStatus {
    if has_pending_approval {
        OscStatus::Blocked
    } else if has_active_turn {
        OscStatus::Working
    } else {
        OscStatus::Idle
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn spawn_approvals_sync(
    client: DaemonClient,
    chat_id: String,
    cmd_tx: mpsc::UnboundedSender<CmdTaskMsg>,
) {
    tokio::spawn(async move {
        if let Ok(resp) = client.get_approvals(&chat_id).await {
            let _ = cmd_tx.send(CmdTaskMsg::ApprovalsSynced {
                chat_id,
                approvals: resp.approvals,
            });
        }
    });
}

fn spawn_approval_decision(
    client: DaemonClient,
    req: DecideApprovalRequest,
    cmd_tx: mpsc::UnboundedSender<CmdTaskMsg>,
) {
    tokio::spawn(async move {
        let approval_id = req.approval_id.clone();
        let result = client
            .decide_approval(&req)
            .await
            .map(|r| r.already_resolved)
            .map_err(|e| e.to_string());
        let _ = cmd_tx.send(CmdTaskMsg::ApprovalDecided {
            approval_id,
            result,
        });
    });
}

enum CmdTaskMsg {
    Finished(Result<CommandOutcome, String>),
    FilesScanned(io::Result<FileIndex>),
    TurnSubmitted {
        client_msg_id: String,
        result: Result<Option<String>, String>,
    },
    ApprovalsSynced {
        chat_id: String,
        approvals: Vec<ToolApprovalRequestPayload>,
    },
    ApprovalDecided {
        approval_id: String,
        result: Result<bool, String>,
    },
}

enum ExternalTtyRequest {
    FilePicker(FilePickerRequest),
    EditFile(PathBuf),
    EditDraft(String),
}

enum ExternalTtyResult {
    FilePicker(Result<FileChooserResult, FileChooserError>),
    EditFile {
        path: PathBuf,
        result: Result<(), ExternalEditorError>,
    },
    EditDraft {
        original: String,
        result: Result<String, ExternalEditorError>,
    },
}

type ExternalTtyTask = Pin<Box<dyn Future<Output = ExternalTtyResult>>>;

impl ExternalTtyRequest {
    fn into_task(
        self,
        root: &Path,
        last_browse_dir: Option<&Path>,
    ) -> Result<ExternalTtyTask, FileChooserError> {
        let root = root.to_path_buf();
        match self {
            Self::FilePicker(request) => {
                let start_dir =
                    resolve_start_dir(&root, last_browse_dir, request.start_path.as_deref())?;
                Ok(Box::pin(async move {
                    ExternalTtyResult::FilePicker(run_yazi_chooser(&root, &start_dir).await)
                }))
            }
            Self::EditFile(path) => Ok(Box::pin(async move {
                let result = run_external_file_editor(&root, &path).await;
                ExternalTtyResult::EditFile { path, result }
            })),
            Self::EditDraft(original) => Ok(Box::pin(async move {
                let result = run_draft_editor(&root, &original).await;
                ExternalTtyResult::EditDraft { original, result }
            })),
        }
    }
}

fn spawn_file_scan(root: &Path, tx: &mpsc::UnboundedSender<CmdTaskMsg>) {
    let root = root.to_path_buf();
    let tx = tx.clone();
    tokio::task::spawn_blocking(move || {
        let _ = tx.send(CmdTaskMsg::FilesScanned(scan_workspace(&root)));
    });
}

fn external_tty_error(message: &str, palette: Palette) -> Line<'static> {
    Line::from(vec![
        Span::styled("Error: ", palette.red_bold()),
        Span::styled(single_line(message), palette.red()),
    ])
}

pub(crate) async fn run_app<W: Write>(
    config: AppConfig,
    endpoint: EndpointFile,
    mut term: InlineTerminal<W>,
    terminal_guard: &mut TerminalGuard,
) -> anyhow::Result<()> {
    let mut client = DaemonClient::new(endpoint.clone())?;
    let mut chat_id = config.chat_id.clone();
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<CmdTaskMsg>();
    spawn_file_scan(&config.cwd, &cmd_tx);

    // 1. Hydrate recent history + initial sequence baseline + bot_id via GET /v1/chat/turns.
    let (mut bot_id, initial_seq, history_turns) = match client.chat_turns(&chat_id, 6).await {
        Ok(resp) if resp.ok => (resp.bot_id, resp.last_seq, resp.turns),
        _ => {
            let fallback_seq = client.latest_seq_fallback(&chat_id).await.unwrap_or(0);
            let inferred_bot = infer_bot_id(&chat_id);
            (inferred_bot, fallback_seq, Vec::new())
        }
    };
    let initial_thread = client
        .chat_threads(Some(&bot_id), true)
        .await
        .ok()
        .and_then(|resp| resp.threads.into_iter().find(|t| t.chat_id == chat_id));
    let mut thread_scope_repo: Option<String> = match initial_thread {
        Some(thread) => normalize_thread_scope_repo(thread.scope_repo.as_deref()),
        None => normalize_thread_scope_repo(Some(&config.repo_slug)),
    };
    let mut display_repo_slug =
        resolve_display_repo_slug(thread_scope_repo.as_deref(), &config.repo_slug);

    // 2. Fetch board snapshot + active model catalog for status header and completion popup.
    let board = client.orca_board(Some(&display_repo_slug)).await.ok();
    let initial_catalog = client.models(Some(&bot_id)).await.ok();
    let mut active_model = board
        .as_ref()
        .and_then(|b| b.model_config.as_ref())
        .map(|mc| mc.active.clone())
        .unwrap_or_default();
    if active_model.provider.is_empty()
        && let Some(ref catalog) = initial_catalog
    {
        active_model = catalog.active.clone();
    }
    let mut explicit_provider = config
        .explicit_provider
        .as_deref()
        .map(normalize_provider)
        .filter(|s| !s.is_empty());
    let mut explicit_model = config
        .explicit_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let (initial_repos, initial_spaces) =
        load_projects_candidates(&config.config_dir, &bot_id, &display_repo_slug);
    let initial_terminals = board
        .as_ref()
        .map(|b| extract_terminal_candidates(b, &bot_id))
        .unwrap_or_default();
    let mut last_reply_md: Option<String> = last_reply_md_from_turns(&history_turns);

    // 3. Connect persistent WS with 30s ping heartbeat + cursor-preserving reconnect.
    let dedup = SeqDeduplicator::new(chat_id.clone(), initial_seq);
    let mut sub_gen: u64 = dedup.generation();
    let mut min_event_seq: u64 = initial_seq;
    let (ws_handle, mut ws_rx) =
        spawn_ws_client(config.state_dir.clone(), endpoint, dedup.clone());
    let mut ws_state = WsConnectionState::Connecting;

    let mut pending_approvals: VecDeque<ToolApprovalRequestPayload> = client
        .get_approvals(&chat_id)
        .await
        .ok()
        .map(|r| r.approvals.into_iter().collect())
        .unwrap_or_default();

    // 4. Emit initial OSC 7501 status + status header + recent 6 turns to native scrollback.
    let mut last_osc_status = compute_osc_status(false, !pending_approvals.is_empty());
    term.write_raw(osc_7501(last_osc_status.as_str()).as_bytes())?;
    if let Some((real_w, real_h)) = current_tty_size(config.poll_tty_size)
        && (real_w, real_h) != term.size()
    {
        term.resize(real_w, real_h, &[], None)?;
    }
    let (w, _) = term.size();
    let board_bots: Vec<BoardBotEntry> = board
        .as_ref()
        .map(|b| b.bots.clone())
        .unwrap_or_default();
    let episodes_total = board.as_ref().map(|b| b.episodes_summary.total).unwrap_or(0);
    let display_model = effective_display_model(&active_model, &explicit_provider, &explicit_model);

    let mut completion_sources = CompletionSources {
        active_provider: display_model.provider.clone(),
        model_catalog: initial_catalog,
        repos: initial_repos,
        spaces: initial_spaces,
        terminals: initial_terminals,
        ..Default::default()
    };

    let mut startup_lines = format_status_header(
        find_bot_entry(&board_bots, &bot_id),
        &chat_id,
        &display_model,
        episodes_total,
        usize::from(w),
        config.palette,
    );
    let history_lines = format_history_turns(&history_turns, usize::from(w), config.palette);
    if !history_lines.is_empty() {
        startup_lines.push(Line::default());
        startup_lines.extend(history_lines);
    }

    let mut editor = InputEditor::new();
    let mut thinking_mode = ThinkingMode::Summary;
    let mut active_turn: Option<ActiveTurn> = None;
    let mut has_established_session = false;
    let mut has_conversation_history = !history_turns.is_empty();
    let mut last_ctrl_c: Option<Instant> = None;
    let mut running_cmd = false;
    let mut switching_thread = false;
    let mut last_thread_list: Vec<String> = Vec::new();
    let mut pending_commit: Vec<Line<'static>> = startup_lines;
    let mut active_external_tty: Option<ExternalTtyTask> = None;
    let mut last_browse_dir: Option<PathBuf> = None;
    // None while a scan is in flight. A refresh requested meanwhile waits for it.
    let mut file_scan_finished_at: Option<Instant> = None;
    let mut refresh_file_index = false;
    let mut clear_screen = false;

    redraw_frame(
        &mut term,
        current_tty_size(config.poll_tty_size),
        &mut pending_commit,
        active_turn.as_ref(),
        &pending_approvals,
        &editor,
        &completion_sources,
        &display_model,
        &ws_state,
        thinking_mode,
        running_cmd,
        config.palette,
        Instant::now(),
    )?;

    let mut input_ticker = interval(INPUT_TICK);
    input_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut spinner_ticker = interval(SPINNER_TICK);
    spinner_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut poll_ticker = interval(POLL_FALLBACK_TICK);
    poll_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);

    let mut exiting = false;

    loop {
        let has_turn = active_turn.is_some();
        let has_approvals = !pending_approvals.is_empty();
        let needs_poll = (has_turn || has_approvals) && ws_state != WsConnectionState::Connected;
        let mut resumed_external_tty = false;

        tokio::select! {
            _ = input_ticker.tick(), if active_external_tty.is_none() => {
                let mut needs_redraw = false;
                let live_size = current_tty_size(config.poll_tty_size);
                let width = usize::from(live_size.unwrap_or_else(|| term.size()).0);
                for _ in 0..MAX_INPUT_EVENTS_PER_TICK {
                    if !event::poll(Duration::ZERO)? {
                        break;
                    }
                    match event::read()? {
                        Event::Resize(_, _) => needs_redraw = true,
                        Event::Paste(pasted) => {
                            last_ctrl_c = None;
                            editor.insert_str(&pasted);
                            needs_redraw = true;
                        }
                        Event::Key(key) if key.kind != KeyEventKind::Release => {
                            needs_redraw = true;
                            let action = handle_key_event(
                                key,
                                &mut editor,
                                &completion_sources,
                                last_reply_md.as_deref(),
                                &last_thread_list,
                                &mut active_turn,
                                &mut pending_approvals,
                                &mut last_ctrl_c,
                                &mut pending_commit,
                                &mut exiting,
                                &client,
                                &ws_handle,
                                &chat_id,
                                &bot_id,
                                &display_repo_slug,
                                thread_scope_repo.as_deref(),
                                &config,
                                &active_model,
                                &explicit_provider,
                                &explicit_model,
                                thinking_mode,
                                has_established_session,
                                has_conversation_history,
                                &mut running_cmd,
                                &mut switching_thread,
                                &cmd_tx,
                                width,
                                Instant::now(),
                            ).await;
                            if action.clear_screen_redraw_header {
                                term.clear_screen()?;
                                let disp = effective_display_model(
                                    &active_model,
                                    &explicit_provider,
                                    &explicit_model,
                                );
                                let mut header = format_status_header(
                                    find_bot_entry(&board_bots, &bot_id),
                                    &chat_id,
                                    &disp,
                                    episodes_total,
                                    width,
                                    config.palette,
                                );
                                header.append(&mut pending_commit);
                                pending_commit = header;
                            }
                            if let Some(seq) = action.osc52_seq {
                                term.write_raw(seq.as_bytes())?;
                            }
                            has_conversation_history |= action.started_turn;
                            if let Some(request) = action.external_tty {
                                match request.into_task(&config.cwd, last_browse_dir.as_deref()) {
                                    Ok(task) => {
                                        if let Some((w, h)) = current_tty_size(config.poll_tty_size)
                                            && (w, h) != term.size()
                                        {
                                            term.resize(w, h, &[], None)?;
                                        }
                                        term.clear()?;
                                        terminal_guard.suspend_for_external_tty()?;
                                        active_external_tty = Some(task);
                                        break;
                                    }
                                    Err(error) => pending_commit.push(external_tty_error(&error.user_message(), config.palette)),
                                }
                            }
                            if exiting {
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                if !needs_redraw && live_size.is_none_or(|size| size == term.size()) {
                    continue;
                }
                if needs_redraw && editor.text().contains("@file:")
                    && file_scan_finished_at.is_some_and(|at| at.elapsed() >= FILE_INDEX_TTL)
                {
                    refresh_file_index = true;
                }
            }
            result = async { active_external_tty.as_mut().expect("external TTY task is active").await }, if active_external_tty.is_some() => {
                active_external_tty = None;
                terminal_guard.resume_after_external_tty()?;
                resumed_external_tty = true;
                match result {
                    ExternalTtyResult::FilePicker(result) => {
                        refresh_file_index = true;
                        match result {
                            Ok(result) => {
                                if let Some(cwd) = result.last_cwd {
                                    last_browse_dir = Some(cwd);
                                }
                                if !result.selected.is_empty() {
                                    let (paths, skipped) = format_selected_paths(&config.cwd, &result.selected);
                                    if !paths.is_empty() {
                                        editor.insert_file_refs(&paths);
                                    }
                                    if skipped > 0 {
                                        pending_commit.push(Line::from(Span::styled(
                                            format!("Skipped {skipped} path(s) that cannot be inserted."),
                                            config.palette.dim(),
                                        )));
                                    }
                                }
                            }
                            Err(error) => pending_commit.push(external_tty_error(&error.user_message(), config.palette)),
                        }
                    }
                    ExternalTtyResult::EditFile { path, result } => match result {
                        Ok(()) => {
                            refresh_file_index = true;
                            let display_path = path.strip_prefix(&config.cwd).unwrap_or(&path);
                            pending_commit.push(Line::from(Span::styled(
                                format!("Edited {}.", single_line(&display_path.to_string_lossy())),
                                config.palette.dim(),
                            )));
                        }
                        Err(error) => pending_commit.push(external_tty_error(&error.user_message(), config.palette)),
                    },
                    ExternalTtyResult::EditDraft { original, result } => match result {
                        Ok(updated) if updated != original => editor.replace_draft(&updated),
                        Ok(_) => {},
                        Err(error) => pending_commit.push(external_tty_error(&error.user_message(), config.palette)),
                    },
                }
            }
            Some(ws_msg) = ws_rx.recv() => {
                let now = Instant::now();
                let width = live_width(&term, config.poll_tty_size);
                match ws_msg {
                    WsMessage::State(st) => {
                        ws_state = st;
                        if ws_state == WsConnectionState::Connected {
                            spawn_approvals_sync(client.clone(), chat_id.clone(), cmd_tx.clone());
                        }
                    }
                    WsMessage::EndpointUpdated(new_ep) => {
                        if let Ok(new_client) = DaemonClient::new(new_ep) {
                            client = new_client;
                        }
                    }
                    WsMessage::ModelSync { chat_id: synced_chat, active } => {
                        if synced_chat.is_none() || synced_chat.as_deref() == Some(chat_id.as_str()) {
                            active_model = active;
                        }
                    }
                    WsMessage::Event {
                        generation,
                        event: record,
                    } => {
                        if !should_accept_ws_event(
                            generation,
                            sub_gen,
                            &record,
                            &chat_id,
                            min_event_seq,
                        ) {
                            continue;
                        }
                        process_chat_event(
                            &record,
                            &chat_id,
                            &bot_id,
                            min_event_seq,
                            &mut active_turn,
                            &mut pending_approvals,
                            &mut last_reply_md,
                            &mut active_model,
                            &mut explicit_provider,
                            &mut explicit_model,
                            &mut has_established_session,
                            &mut pending_commit,
                            width,
                            config.palette,
                            now,
                        );
                    }
                }
            }
            Some(cmd_msg) = cmd_rx.recv() => {
                match cmd_msg {
                    CmdTaskMsg::FilesScanned(result) => {
                        file_scan_finished_at = Some(Instant::now());
                        if let Ok(index) = result {
                            completion_sources.files = index;
                        }
                    }
                    CmdTaskMsg::TurnSubmitted { client_msg_id, result } => {
                        match result {
                            Ok(Some(tid)) => {
                                if let Some(turn) = active_turn.as_mut()
                                    && turn.client_msg_id == client_msg_id
                                    && turn.turn_id.is_none()
                                {
                                    turn.turn_id = Some(tid.clone());
                                    if turn.cancelling {
                                        send_cancel_async(client.clone(), &ws_handle, &chat_id, Some(tid));
                                    }
                                }
                            }
                            Ok(None) => {
                                if active_turn.as_ref().is_some_and(|t| t.client_msg_id == client_msg_id && t.turn_id.is_none()) {
                                    active_turn = None;
                                    pending_commit.push(Line::from(vec![
                                        Span::styled("Error: ".to_string(), config.palette.red_bold()),
                                        Span::styled("botd did not return turn_id".to_string(), config.palette.red()),
                                    ]));
                                }
                            }
                            Err(err_msg) => {
                                if active_turn.as_ref().is_some_and(|t| t.client_msg_id == client_msg_id && t.turn_id.is_none()) {
                                    active_turn = None;
                                    pending_commit.push(Line::from(vec![
                                        Span::styled("Error: ".to_string(), config.palette.red_bold()),
                                        Span::styled(
                                            format!("botd submission could not be confirmed: {err_msg}"),
                                            config.palette.red(),
                                        ),
                                    ]));
                                }
                            }
                        }
                    }
                    CmdTaskMsg::ApprovalsSynced {
                        chat_id: synced_chat,
                        approvals,
                    } => {
                        if synced_chat == chat_id {
                            pending_approvals = approvals.into_iter().collect();
                        }
                    }
                    CmdTaskMsg::ApprovalDecided {
                        approval_id,
                        result,
                    } => match result {
                        Ok(true) => {
                            pending_approvals.retain(|p| p.approval_id != approval_id);
                        }
                        Ok(false) => {}
                        Err(err_msg) => {
                            pending_commit.push(Line::from(vec![
                                Span::styled("Error: ".to_string(), config.palette.red_bold()),
                                Span::styled(
                                    format!("审批操作失败: {err_msg}"),
                                    config.palette.red(),
                                ),
                            ]));
                        }
                    },
                    CmdTaskMsg::Finished(result) => {
                running_cmd = false;
                switching_thread = false;
                match result {
                    Ok(CommandOutcome::Print(lines)) => {
                        pending_commit.extend(lines);
                    }
                    Ok(CommandOutcome::ModelSelected { active, catalog, lines }) => {
                        active_model = active;
                        explicit_provider = None;
                        explicit_model = None;
                        has_established_session = false;
                        if let Some(cat) = catalog {
                            completion_sources.model_catalog = Some(*cat);
                        }
                        pending_commit.extend(lines);
                    }
                    Ok(CommandOutcome::ModelSynced { active, catalog, lines }) => {
                        active_model = active;
                        if let Some(cat) = catalog {
                            completion_sources.model_catalog = Some(*cat);
                        }
                        pending_commit.extend(lines);
                    }
                    Ok(CommandOutcome::BoardRefreshed { terminals, lines }) => {
                        completion_sources.terminals = terminals;
                        let (repos, spaces) = load_projects_candidates(
                            &config.config_dir,
                            &bot_id,
                            &display_repo_slug,
                        );
                        completion_sources.repos = repos;
                        completion_sources.spaces = spaces;
                        pending_commit.extend(lines);
                    }
                    Ok(CommandOutcome::ClearContext {
                        chat_id: cleared_chat,
                        last_seq,
                    }) => {
                        let width = live_width(&term, config.poll_tty_size);
                        clear_screen = true;
                        pending_commit.clear();
                        pending_approvals.clear();
                        chat_id = cleared_chat.clone();
                        has_established_session = false;
                        has_conversation_history = false;
                        last_reply_md = None;
                        min_event_seq = last_seq;
                        sub_gen = ws_handle.subscribe(cleared_chat, last_seq);
                        let post_clear_events = drain_stale_ws_messages(
                            &mut ws_rx,
                            &mut ws_state,
                            &mut client,
                            &mut active_model,
                            &chat_id,
                            sub_gen,
                            min_event_seq,
                        );
                        let disp = effective_display_model(
                            &active_model,
                            &explicit_provider,
                            &explicit_model,
                        );
                        pending_commit.extend(format_status_header(
                            find_bot_entry(&board_bots, &bot_id),
                            &chat_id,
                            &disp,
                            episodes_total,
                            width,
                            config.palette,
                        ));
                        pending_commit.push(Line::from(Span::styled(
                            CLEAR_CONTEXT_NOTICE.to_string(),
                            config.palette.dim(),
                        )));
                        let now = Instant::now();
                        for ev in post_clear_events {
                            process_chat_event(
                                &ev,
                                &chat_id,
                                &bot_id,
                                min_event_seq,
                                &mut active_turn,
                                &mut pending_approvals,
                                &mut last_reply_md,
                                &mut active_model,
                                &mut explicit_provider,
                                &mut explicit_model,
                                &mut has_established_session,
                                &mut pending_commit,
                                width,
                                config.palette,
                                now,
                            );
                        }
                    }
                    Ok(CommandOutcome::ThreadsListed { thread_ids, lines }) => {
                        last_thread_list = thread_ids;
                        pending_commit.extend(lines);
                    }
                    Ok(CommandOutcome::SwitchThread {
                        chat_id: next_chat,
                        bot_id: next_bot,
                        scope_repo,
                        last_seq,
                        turns,
                        lines,
                    }) => {
                        let width = live_width(&term, config.poll_tty_size);
                        let prev_bot = bot_id.clone();
                        pending_approvals.clear();
                        chat_id = next_chat.clone();
                        bot_id = if next_bot.is_empty() {
                            infer_bot_id(&chat_id)
                        } else {
                            next_bot
                        };
                        if bot_id != prev_bot {
                            last_thread_list.clear();
                        }
                        thread_scope_repo = normalize_thread_scope_repo(scope_repo.as_deref());
                        display_repo_slug = resolve_display_repo_slug(
                            thread_scope_repo.as_deref(),
                            &config.repo_slug,
                        );
                        has_established_session = false;
                        has_conversation_history = !turns.is_empty();
                        last_reply_md = last_reply_md_from_turns(&turns);
                        let (repos, spaces) = load_projects_candidates(
                            &config.config_dir,
                            &bot_id,
                            &display_repo_slug,
                        );
                        completion_sources.repos = repos;
                        completion_sources.spaces = spaces;
                        min_event_seq = last_seq;
                        sub_gen = ws_handle.subscribe(next_chat, last_seq);
                        spawn_approvals_sync(client.clone(), chat_id.clone(), cmd_tx.clone());
                        let post_switch_events = drain_stale_ws_messages(
                            &mut ws_rx,
                            &mut ws_state,
                            &mut client,
                            &mut active_model,
                            &chat_id,
                            sub_gen,
                            min_event_seq,
                        );
                        pending_commit.extend(lines);
                        let history_lines = format_history_turns(&turns, width, config.palette);
                        if !history_lines.is_empty() {
                            pending_commit.push(Line::default());
                            pending_commit.extend(history_lines);
                        }
                        let now = Instant::now();
                        for ev in post_switch_events {
                            process_chat_event(
                                &ev,
                                &chat_id,
                                &bot_id,
                                min_event_seq,
                                &mut active_turn,
                                &mut pending_approvals,
                                &mut last_reply_md,
                                &mut active_model,
                                &mut explicit_provider,
                                &mut explicit_model,
                                &mut has_established_session,
                                &mut pending_commit,
                                width,
                                config.palette,
                                now,
                            );
                        }
                    }
                    Ok(CommandOutcome::SetThinking { mode, lines }) => {
                        thinking_mode = mode;
                        if let Some(turn) = active_turn.as_mut() {
                            turn.renderer.set_thinking_mode(mode);
                        }
                        pending_commit.extend(lines);
                    }
                    Ok(CommandOutcome::CancelTurn) => {
                        let width = live_width(&term, config.poll_tty_size);
                        cancel_active_turn(
                            &mut active_turn,
                            &client,
                            &ws_handle,
                            &chat_id,
                            &mut pending_commit,
                            width,
                        );
                    }
                    Ok(CommandOutcome::Exit) => {
                        pending_commit.push(Line::from("Bye."));
                        exiting = true;
                    }
                    Err(err_msg) => {
                        pending_commit.push(Line::from(vec![
                            Span::styled("Error: ".to_string(), config.palette.red_bold()),
                            Span::styled(err_msg, config.palette.red()),
                        ]));
                    }
                }
                    }
                }
            }
            _ = spinner_ticker.tick(), if (has_turn || has_approvals) && active_external_tty.is_none() => {
                if let Some(turn) = active_turn.as_mut() {
                    turn.renderer.tick_spinner();
                }
            }
            _ = poll_ticker.tick(), if needs_poll => {
                let cursor = dedup.last_seq().max(min_event_seq);
                if let Ok(page) = client.list_events(&chat_id, cursor, 200).await {
                    let now = Instant::now();
                    let width = live_width(&term, config.poll_tty_size);
                    for mut ev in page.events {
                        if ev.chat_id.is_empty() {
                            ev.chat_id = chat_id.clone();
                        }
                        if dedup.accept_with_generation(&ev.chat_id, ev.seq) == Some(sub_gen) {
                            process_chat_event(
                                &ev,
                                &chat_id,
                                &bot_id,
                                min_event_seq,
                                &mut active_turn,
                                &mut pending_approvals,
                                &mut last_reply_md,
                                &mut active_model,
                                &mut explicit_provider,
                                &mut explicit_model,
                                &mut has_established_session,
                                &mut pending_commit,
                                width,
                                config.palette,
                                now,
                            );
                        }
                    }
                }
            }
        }

        if refresh_file_index && file_scan_finished_at.is_some() {
            spawn_file_scan(&config.cwd, &cmd_tx);
            file_scan_finished_at = None;
            refresh_file_index = false;
        }
        if active_external_tty.is_some() {
            // The child owns the TTY; background events have only updated app state.
            continue;
        }
        if std::mem::take(&mut clear_screen) {
            term.clear_screen()?;
        }
        let disp = effective_display_model(&active_model, &explicit_provider, &explicit_model);
        completion_sources.active_provider = disp.provider.clone();
        let live_size = current_tty_size(config.poll_tty_size);
        if exiting {
            if let Some((real_w, real_h)) = live_size
                && (real_w, real_h) != term.size()
            {
                if !pending_commit.is_empty() {
                    term.resize_and_commit_and_draw(
                        real_w,
                        real_h,
                        &pending_commit,
                        &[],
                        None,
                    )?;
                    pending_commit.clear();
                } else {
                    term.resize(real_w, real_h, &[], None)?;
                }
                break;
            }
            if !pending_commit.is_empty() {
                term.commit_and_draw(&pending_commit, &[], None)?;
                pending_commit.clear();
            } else {
                term.clear()?;
            }
            break;
        }
        redraw_frame(
            &mut term,
            live_size,
            &mut pending_commit,
            active_turn.as_ref(),
            &pending_approvals,
            &editor,
            &completion_sources,
            &disp,
            &ws_state,
            thinking_mode,
            running_cmd,
            config.palette,
            Instant::now(),
        )?;
        let desired_osc = compute_osc_status(active_turn.is_some(), !pending_approvals.is_empty());
        if resumed_external_tty || desired_osc != last_osc_status {
            last_osc_status = desired_osc;
            term.write_raw(osc_7501(desired_osc.as_str()).as_bytes())?;
        }
    }

    ws_handle.shutdown();
    term.clear()?;
    term.write_raw(osc_7501("idle").as_bytes())?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn handle_key_event(
    key: KeyEvent,
    editor: &mut InputEditor,
    completion_sources: &CompletionSources,
    last_reply_md: Option<&str>,
    cached_threads: &[String],
    active_turn: &mut Option<ActiveTurn>,
    pending_approvals: &mut VecDeque<ToolApprovalRequestPayload>,
    last_ctrl_c: &mut Option<Instant>,
    pending_commit: &mut Vec<Line<'static>>,
    exiting: &mut bool,
    client: &DaemonClient,
    ws_handle: &WsHandle,
    chat_id: &str,
    bot_id: &str,
    display_repo_slug: &str,
    thread_scope_repo: Option<&str>,
    config: &AppConfig,
    active_model: &ModelSelection,
    explicit_provider: &Option<String>,
    explicit_model: &Option<String>,
    thinking_mode: ThinkingMode,
    has_established_session: bool,
    has_conversation_history: bool,
    running_cmd: &mut bool,
    switching_thread: &mut bool,
    cmd_tx: &mpsc::UnboundedSender<CmdTaskMsg>,
    width: usize,
    now: Instant,
) -> KeyAction {
    let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
    let alt = key.modifiers.contains(KeyModifiers::ALT);
    let shift = key.modifiers.contains(KeyModifiers::SHIFT);
    let local_command_available = !*running_cmd && !*switching_thread;
    let popup_allowed = active_turn.is_none() && local_command_available;
    let input_avail = width.saturating_sub(1).saturating_sub(5).max(4);

    if ctrl && key.code == KeyCode::Char('o') {
        *last_ctrl_c = None;
        return KeyAction {
            external_tty: local_command_available.then_some(ExternalTtyRequest::FilePicker(
                FilePickerRequest { start_path: None },
            )),
            ..KeyAction::default()
        };
    }

    if ctrl && key.code == KeyCode::Char('g') {
        *last_ctrl_c = None;
        return KeyAction {
            external_tty: local_command_available
                .then(|| ExternalTtyRequest::EditDraft(editor.text().to_owned())),
            ..KeyAction::default()
        };
    }

    if ctrl && key.code == KeyCode::Char('l') {
        *last_ctrl_c = None;
        return KeyAction {
            clear_screen_redraw_header: true,
            ..KeyAction::default()
        };
    }

    if ctrl && key.code == KeyCode::Char('c') {
        if active_turn.is_some() {
            *last_ctrl_c = None;
            cancel_active_turn(active_turn, client, ws_handle, chat_id, pending_commit, width);
            return KeyAction::default();
        }
        if let Some(front) = pending_approvals.front() {
            *last_ctrl_c = None;
            send_cancel_async(
                client.clone(),
                ws_handle,
                chat_id,
                (!front.turn_id.is_empty()).then(|| front.turn_id.clone()),
            );
            return KeyAction::default();
        }
        if !editor.is_empty() {
            *last_ctrl_c = None;
            editor.clear();
            return KeyAction::default();
        }
        if let Some(prev) = *last_ctrl_c
            && now.saturating_duration_since(prev) <= CTRL_C_EXIT_WINDOW
        {
            pending_commit.push(Line::from("Bye."));
            *exiting = true;
            return KeyAction::default();
        }
        *last_ctrl_c = Some(now);
        pending_commit.push(Line::from(Span::styled(
            "再按一次 Ctrl+C 或输入 /exit 退出。".to_string(),
            config.palette.dim(),
        )));
        return KeyAction::default();
    }

    if ctrl && key.code == KeyCode::Char('d') && editor.is_empty() && active_turn.is_none() {
        pending_commit.push(Line::from("Bye."));
        *exiting = true;
        return KeyAction::default();
    }

    if key.code == KeyCode::Esc {
        *last_ctrl_c = None;
        if active_turn.is_some() {
            cancel_active_turn(active_turn, client, ws_handle, chat_id, pending_commit, width);
            return KeyAction::default();
        }
        if let Some(front) = pending_approvals.front() {
            send_cancel_async(
                client.clone(),
                ws_handle,
                chat_id,
                (!front.turn_id.is_empty()).then(|| front.turn_id.clone()),
            );
            return KeyAction::default();
        }
        if popup_allowed && editor.active_completion(completion_sources).is_some() {
            editor.dismiss_popup();
            return KeyAction::default();
        }
        return KeyAction::default();
    }

    *last_ctrl_c = None;

    if !pending_approvals.is_empty() && editor.is_empty() && !ctrl && !alt && !shift {
        let decision = match key.code {
            KeyCode::Char('y' | 'Y') => Some(ApprovalDecision::AllowOnce),
            KeyCode::Char('a' | 'A') => Some(ApprovalDecision::AllowSession),
            KeyCode::Char('n' | 'N') => Some(ApprovalDecision::Deny),
            _ => None,
        };
        if let Some(decision) = decision
            && let Some(front) = pending_approvals.front()
        {
            if decision == ApprovalDecision::AllowSession && !front.allow_session_supported {
                pending_commit.push(Line::from(Span::styled(
                    "此命令不支持本会话放行，请按 y 允许一次或 n 拒绝。".to_string(),
                    config.palette.yellow(),
                )));
                return KeyAction::default();
            }
            let req = DecideApprovalRequest {
                chat_id: chat_id.to_string(),
                approval_id: front.approval_id.clone(),
                turn_id: (!front.turn_id.is_empty()).then(|| front.turn_id.clone()),
                decision,
                message: None,
            };
            spawn_approval_decision(client.clone(), req, cmd_tx.clone());
            return KeyAction::default();
        }
    }

    match key.code {
        KeyCode::Enter if shift || alt => {
            editor.insert_char('\n');
        }
        KeyCode::Enter => {
            if local_command_available && let Some(edit) = parse_edit_command(editor.text()) {
                let request = edit.and_then(|target| match target {
                    EditTarget::Draft => Ok(ExternalTtyRequest::EditDraft(String::new())),
                    EditTarget::File(raw) => resolve_edit_target(&config.cwd, &raw)
                        .map(ExternalTtyRequest::EditFile)
                        .map_err(|error| error.user_message()),
                });
                return match request {
                    Ok(request) => {
                        editor.clear();
                        KeyAction {
                            external_tty: Some(request),
                            ..KeyAction::default()
                        }
                    }
                    Err(error) => {
                        pending_commit.push(external_tty_error(&error, config.palette));
                        KeyAction::default()
                    }
                };
            }
            if popup_allowed && editor.try_accept_completion_on_enter(completion_sources) {
                return KeyAction::default();
            }
            let preview_trimmed = editor.text().trim();
            if local_command_available && let Some(request) = parse_files_command(preview_trimmed) {
                editor.submit();
                return KeyAction {
                    external_tty: Some(ExternalTtyRequest::FilePicker(request)),
                    ..KeyAction::default()
                };
            }
            if preview_trimmed.is_empty() {
                editor.submit();
                return KeyAction::default();
            }
            if !preview_trimmed.starts_with('/') {
                if *switching_thread {
                    pending_commit.push(Line::from(Span::styled(
                        "正在切换线程，请稍候再发送（草稿已保留）…".to_string(),
                        config.palette.dim(),
                    )));
                    return KeyAction::default();
                }
                if *running_cmd {
                    pending_commit.push(Line::from(Span::styled(
                        "命令执行中，请稍候再发送（草稿已保留）…".to_string(),
                        config.palette.dim(),
                    )));
                    return KeyAction::default();
                }
                if active_turn.is_some() {
                    pending_commit.push(Line::from(Span::styled(
                        "当前回复进行中，请先等待完成或按 Ctrl+C 取消（草稿已保留）。".to_string(),
                        config.palette.dim(),
                    )));
                    return KeyAction::default();
                }
            } else {
                let is_local_immediate = matches!(preview_trimmed, "/stop" | "/exit" | "/quit")
                    || preview_trimmed == "/copy"
                    || preview_trimmed.starts_with("/copy ");
                if !is_local_immediate && (*switching_thread || *running_cmd) {
                    pending_commit.push(Line::from(Span::styled(
                        "上一条命令仍在执行中，请稍候（草稿已保留）…".to_string(),
                        config.palette.dim(),
                    )));
                    return KeyAction::default();
                }
            }
            let raw = editor.submit();
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return KeyAction::default();
            }
            if trimmed == "/stop" {
                if active_turn.is_some() {
                    cancel_active_turn(active_turn, client, ws_handle, chat_id, pending_commit, width);
                } else {
                    pending_commit.push(Line::from("No active turn."));
                }
                return KeyAction::default();
            }
            if trimmed == "/exit" || trimmed == "/quit" {
                pending_commit.push(Line::from("Bye."));
                *exiting = true;
                return KeyAction::default();
            }
            if trimmed == "/copy" || trimmed.starts_with("/copy ") {
                let copy_arg = trimmed.strip_prefix("/copy").unwrap_or("").trim();
                let outcome = prepare_copy_command(copy_arg, last_reply_md, config.palette);
                pending_commit.push(outcome.message);
                return KeyAction {
                    osc52_seq: outcome.osc52_seq,
                    ..KeyAction::default()
                };
            }
            if (trimmed == "/clear" || trimmed.starts_with("/clear ")) && active_turn.is_some() {
                pending_commit.push(Line::from(Span::styled(
                    CLEAR_IN_PROGRESS_MSG.to_string(),
                    config.palette.yellow(),
                )));
                return KeyAction::default();
            }
            if trimmed.starts_with('/') {
                if active_turn.is_some()
                    && !matches!(
                        trimmed.split_whitespace().next(),
                        Some("/thinking" | "/help" | "/approve" | "/deny" | "/permission")
                    )
                {
                    pending_commit.push(Line::from(Span::styled(
                        "当前回复进行中，请先等待完成或输入 /stop / 按 Ctrl+C 取消。".to_string(),
                        config.palette.dim(),
                    )));
                    return KeyAction::default();
                }
                *running_cmd = true;
                *switching_thread = is_thread_transition_command(trimmed);
                let ctx = CommandContext {
                    client: client.clone(),
                    chat_id: chat_id.to_string(),
                    bot_id: bot_id.to_string(),
                    repo_slug: display_repo_slug.to_string(),
                    cwd: config.cwd.clone(),
                    config_dir: config.config_dir.clone(),
                    thinking_mode,
                    active_model: effective_display_model(
                        active_model,
                        explicit_provider,
                        explicit_model,
                    ),
                    cached_threads: cached_threads.to_vec(),
                    head_approval: pending_approvals.front().cloned(),
                };
                let cmd_line = trimmed.to_string();
                let tx = cmd_tx.clone();
                let palette = config.palette;
                tokio::spawn(async move {
                    let res = execute_slash_command(&ctx, &cmd_line, width, palette).await;
                    let _ = tx.send(CmdTaskMsg::Finished(res));
                });
                return KeyAction::default();
            }

            append_user_echo(
                pending_commit,
                trimmed,
                has_conversation_history,
                width,
                config.palette,
            );

            let disp = effective_display_model(active_model, explicit_provider, explicit_model);
            let client_msg_id = format!("tui-{}", Uuid::new_v4());
            let req = build_send_chat_request(
                chat_id,
                client_msg_id.clone(),
                trimmed,
                thread_scope_repo,
                explicit_provider,
                explicit_model,
            );

            let renderer = ActiveTurnRenderer::new(
                config.palette,
                thinking_mode,
                disp.provider,
                disp.model,
                has_established_session,
                now,
            );
            *active_turn = Some(ActiveTurn {
                client_msg_id: client_msg_id.clone(),
                turn_id: None,
                renderer,
                cancelling: false,
                reply_buf: String::new(),
            });

            // Dispatch POST /v1/chat/send asynchronously so `you>` + spinner paint in 0ms
            // and Ctrl+C stays immediately responsive even if botd is slow to ack.
            let submit_client = client.clone();
            let submit_tx = cmd_tx.clone();
            tokio::spawn(async move {
                let result = submit_client
                    .send_chat(&req)
                    .await
                    .map(|r| r.turn_id.filter(|s| !s.is_empty()))
                    .map_err(|e| e.to_string());
                let _ = submit_tx.send(CmdTaskMsg::TurnSubmitted {
                    client_msg_id,
                    result,
                });
            });
            return KeyAction {
                started_turn: true,
                ..KeyAction::default()
            };
        }
        KeyCode::Tab => {
            if popup_allowed {
                editor.accept_completion(completion_sources);
            }
        }
        KeyCode::Left => editor.move_left(),
        KeyCode::Right => editor.move_right(),
        KeyCode::Home => editor.move_home(),
        KeyCode::End => editor.move_end(),
        KeyCode::Up => {
            if !popup_allowed || !editor.popup_prev(completion_sources) {
                editor.move_up_or_history(input_avail);
            }
        }
        KeyCode::Down => {
            if !popup_allowed || !editor.popup_next(completion_sources) {
                editor.move_down_or_history(input_avail);
            }
        }
        KeyCode::Backspace => editor.backspace(),
        KeyCode::Delete => editor.delete_forward(),
        KeyCode::Char('a') if ctrl => editor.move_home(),
        KeyCode::Char('e') if ctrl => editor.move_end(),
        KeyCode::Char('u') if ctrl => editor.kill_to_start(),
        KeyCode::Char('k') if ctrl => editor.kill_to_end(),
        KeyCode::Char('w') if ctrl => editor.delete_word_backward(),
        KeyCode::Char(c) if !ctrl && !alt => editor.insert_char(c),
        _ => {}
    }
    KeyAction::default()
}

fn append_user_echo(
    out: &mut Vec<Line<'static>>,
    text: &str,
    has_history: bool,
    width: usize,
    palette: Palette,
) {
    if has_history {
        out.extend(turn_separator_lines(width, palette));
    } else {
        out.push(Line::default());
    }

    for (idx, line_text) in text.lines().enumerate() {
        let prefix = if idx == 0 {
            Span::styled("you> ", palette.user_prompt())
        } else {
            Span::raw("     ")
        };
        let line = Line::from(vec![
            prefix,
            Span::styled(line_text.to_owned(), palette.user_text()),
        ]);
        out.extend(wrap_styled_line(&line, width.max(12), "     ", Style::default()));
    }

    out.push(Line::default());
}

fn cancel_active_turn(
    active_turn: &mut Option<ActiveTurn>,
    client: &DaemonClient,
    ws_handle: &WsHandle,
    chat_id: &str,
    pending_commit: &mut Vec<Line<'static>>,
    width: usize,
) {
    let Some(turn) = active_turn.as_mut() else {
        return;
    };
    if turn.cancelling {
        return;
    }
    turn.cancelling = true;
    pending_commit.extend(turn.renderer.mark_cancelling(width));
    send_cancel_async(client.clone(), ws_handle, chat_id, turn.turn_id.clone());
}

fn send_cancel_async(
    client: DaemonClient,
    ws_handle: &WsHandle,
    chat_id: &str,
    turn_id: Option<String>,
) {
    ws_handle.cancel(chat_id.to_string(), turn_id.clone());
    let req = CancelChatRequest {
        chat_id: chat_id.to_string(),
        turn_id,
    };
    tokio::spawn(async move {
        let _ = client.cancel_chat(&req).await;
    });
}

#[allow(clippy::too_many_arguments)]
fn process_chat_event(
    event: &ChatEventRecord,
    chat_id: &str,
    bot_id: &str,
    min_event_seq: u64,
    active_turn: &mut Option<ActiveTurn>,
    pending_approvals: &mut VecDeque<ToolApprovalRequestPayload>,
    last_reply_md: &mut Option<String>,
    active_model: &mut ModelSelection,
    explicit_provider: &mut Option<String>,
    explicit_model: &mut Option<String>,
    has_established_session: &mut bool,
    pending_commit: &mut Vec<Line<'static>>,
    width: usize,
    palette: Palette,
    now: Instant,
) -> bool {
    if event.seq <= min_event_seq {
        return false;
    }
    if !event.chat_id.is_empty() && event.chat_id != chat_id {
        return false;
    }

    if event.kind == "tool_approval_request" {
        if let Ok(req) =
            serde_json::from_value::<ToolApprovalRequestPayload>(event.payload.clone())
        {
            if !pending_approvals
                .iter()
                .any(|p| p.approval_id == req.approval_id)
            {
                pending_approvals.push_back(req);
            }
        }
        return false;
    }
    if event.kind == "tool_approval_resolved" {
        if let Ok(ev) =
            serde_json::from_value::<ToolApprovalResolvedPayload>(event.payload.clone())
        {
            pending_approvals.retain(|p| p.approval_id != ev.approval_id);
            if ev.decision != ApprovalDecision::Deny
                && matches!(
                    ev.reason,
                    herdr_bot_protocol::ApprovalResolutionReason::SafeReadonly
                        | herdr_bot_protocol::ApprovalResolutionReason::SessionRule
                )
            {
                return false;
            }
            let line = format_approval_resolved_line(&ev, palette);
            if let Some(turn) = active_turn.as_mut() {
                pending_commit.extend(turn.renderer.push_async_notice(vec![line]));
            } else {
                pending_commit.push(line);
            }
        }
        return false;
    }

    match route_async_event(event, bot_id, width, palette) {
        AsyncEventRoute::Ignore => return false,
        AsyncEventRoute::Notice { lines, model_sync } => {
            if let Some(synced) = model_sync {
                if synced.provider != active_model.provider || synced.model != active_model.model {
                    *has_established_session = false;
                }
                *active_model = synced;
                if explicit_provider.is_some() {
                    *explicit_provider = Some(active_model.provider.clone());
                    *explicit_model = if active_model.model.is_empty() {
                        None
                    } else {
                        Some(active_model.model.clone())
                    };
                }
            }
            if let Some(turn) = active_turn.as_mut() {
                pending_commit.extend(turn.renderer.push_async_notice(lines));
            } else {
                pending_commit.extend(lines);
            }
            return false;
        }
        AsyncEventRoute::NotAsync => {}
    }

    let Some(turn) = active_turn.as_mut() else {
        return false;
    };
    let Some(ev_turn_id) = event.turn_id.as_deref() else {
        return false;
    };
    if event.kind == "user_msg"
        && event.payload.get("client_msg_id").and_then(|v| v.as_str())
            == Some(turn.client_msg_id.as_str())
        && turn.turn_id.is_none()
    {
        turn.turn_id = Some(ev_turn_id.to_string());
    }
    if turn.turn_id.as_deref() != Some(ev_turn_id) {
        return false;
    }

    if event.kind == "delta"
        && let Ok(delta) = serde_json::from_value::<DeltaPayload>(event.payload.clone())
        && !delta.text.is_empty()
    {
        turn.reply_buf.push_str(&delta.text);
    } else if event.kind == "turn_done"
        && let Ok(done) = serde_json::from_value::<TurnDonePayload>(event.payload.clone())
        && (done.status.is_empty() || done.status == "succeeded")
    {
        let cached = done
            .reply_md
            .filter(|s| !s.is_empty())
            .or_else(|| (!turn.reply_buf.is_empty()).then(|| turn.reply_buf.clone()));
        if let Some(reply) = cached {
            *last_reply_md = Some(reply);
        }
    }

    let update = turn.renderer.handle_event(event, width, now);
    if update.session_became_established {
        *has_established_session = true;
    }
    pending_commit.extend(update.committed_lines);
    if update.turn_finished {
        *active_turn = None;
        return true;
    }
    false
}

#[allow(clippy::too_many_arguments)]
fn redraw_frame<W: Write>(
    term: &mut InlineTerminal<W>,
    live_size: Option<(u16, u16)>,
    pending_commit: &mut Vec<Line<'static>>,
    active_turn: Option<&ActiveTurn>,
    pending_approvals: &VecDeque<ToolApprovalRequestPayload>,
    editor: &InputEditor,
    completion_sources: &CompletionSources,
    display_model: &ModelSelection,
    ws_state: &WsConnectionState,
    thinking_mode: ThinkingMode,
    running_cmd: bool,
    palette: Palette,
    now: Instant,
) -> std::io::Result<()> {
    let current_size = term.size();
    let (w, h) = live_size
        .map(|(rw, rh)| (rw.max(2), rh.max(2)))
        .unwrap_or(current_size);
    let resized = (w, h) != current_size;

    let (vp, cursor) = build_viewport(
        active_turn,
        pending_approvals,
        editor,
        completion_sources,
        display_model,
        ws_state,
        thinking_mode,
        running_cmd,
        usize::from(w),
        usize::from(h),
        palette,
        now,
    );
    if resized {
        if pending_commit.is_empty() {
            term.resize(w, h, &vp, cursor)
        } else {
            let committed = std::mem::take(pending_commit);
            term.resize_and_commit_and_draw(w, h, &committed, &vp, cursor)
        }
    } else if pending_commit.is_empty() {
        term.draw(&vp, cursor)
    } else {
        let committed = std::mem::take(pending_commit);
        term.commit_and_draw(&committed, &vp, cursor)
    }
}

#[allow(clippy::too_many_arguments)]
fn build_viewport(
    active_turn: Option<&ActiveTurn>,
    pending_approvals: &VecDeque<ToolApprovalRequestPayload>,
    editor: &InputEditor,
    completion_sources: &CompletionSources,
    display_model: &ModelSelection,
    ws_state: &WsConnectionState,
    thinking_mode: ThinkingMode,
    running_cmd: bool,
    width: usize,
    height: usize,
    palette: Palette,
    now: Instant,
) -> (Vec<Line<'static>>, Option<(u16, u16)>) {
    let safe_w = width.saturating_sub(1).max(1);
    let max_total = height.saturating_sub(3).clamp(2, 12);
    let prompt_label = "you> ";
    let prompt_cont = "     ";
    let prompt_w = display_width(prompt_label);
    let input_avail = safe_w.saturating_sub(prompt_w).max(4);
    let max_input_rows = max_total.saturating_sub(1).clamp(1, 4);
    let rendered_input = editor.render_wrapped(input_avail, max_input_rows);
    let dock_rows = 1 + rendered_input.lines.len(); // divider + 1..=4 input rows
    let above_budget = max_total.saturating_sub(dock_rows);

    let mut lines: Vec<Line<'static>> = Vec::new();

    let card_lines = if let Some(head) = pending_approvals.front() {
        render_approval_card(
            head,
            pending_approvals.len(),
            width,
            above_budget.min(4),
            palette,
            now_epoch_ms(),
        )
    } else {
        Vec::new()
    };
    let remaining_above = above_budget.saturating_sub(card_lines.len());

    if let Some(turn) = active_turn {
        lines.extend(
            turn.renderer
                .render_live_lines(width, remaining_above.min(8), now),
        );
    } else if running_cmd && remaining_above > 0 {
        lines.push(Line::from(Span::styled(
            "⠋ 执行命令中…".to_string(),
            palette.dim(),
        )));
    } else if remaining_above > 0
        && let Some(comp) = editor.active_completion(completion_sources)
    {
        lines.extend(render_completion_popup(
            &comp,
            safe_w,
            remaining_above.min(6),
            palette,
        ));
    }
    lines.extend(card_lines);

    // Subtle divider line with right-aligned engine, WS indicator, and multiline scroll badge.
    let ws_badge = match ws_state {
        WsConnectionState::Connected => "ws",
        WsConnectionState::Connecting => "ws…",
        WsConnectionState::Reconnecting => "reconnecting",
        WsConnectionState::Closed => "offline",
    };
    let think_tag = if thinking_mode == ThinkingMode::Summary {
        String::new()
    } else {
        format!(" · think:{}", thinking_mode.as_str())
    };
    let line_tag = if rendered_input.total_rows > rendered_input.lines.len() {
        format!(
            " · L{}/{}",
            rendered_input.cursor_abs_row, rendered_input.total_rows
        )
    } else {
        String::new()
    };
    let status_badge = if let Some(head) = pending_approvals.front() {
        if head.allow_session_supported {
            format!(" Needs you · y/a/n 审批 · Esc 取消{line_tag} ")
        } else {
            format!(" Needs you · y/n 审批 · Esc 取消{line_tag} ")
        }
    } else if active_turn.is_some() {
        format!(
            " {} · Esc/Ctrl+C 取消{line_tag} ",
            display_model.engine_label()
        )
    } else {
        format!(
            " {} · {ws_badge}{think_tag}{line_tag} ",
            display_model.engine_label()
        )
    };
    let badge_clean = truncate_display_width(&single_line(&status_badge), safe_w.saturating_sub(4));
    let badge_w = display_width(&badge_clean);
    let rule_left = safe_w.saturating_sub(badge_w);
    lines.push(Line::from(vec![
        Span::styled("─".repeat(rule_left), palette.border()),
        Span::styled(badge_clean, palette.dim()),
    ]));

    // Multi-line soft-wrapped input area (`1..=4` rows).
    let input_start_row = lines.len();
    for (idx, row_text) in rendered_input.lines.iter().enumerate() {
        let prefix = if idx == 0 { prompt_label } else { prompt_cont };
        lines.push(Line::from(vec![
            Span::styled(prefix, palette.user_prompt()),
            Span::styled(row_text.clone(), palette.user_text()),
        ]));
    }

    let cursor_x = (prompt_w + rendered_input.cursor_col).min(safe_w) as u16;
    let cursor_y = (input_start_row + rendered_input.cursor_row) as u16;
    (lines, Some((cursor_x, cursor_y)))
}

fn render_completion_popup(
    comp: &ActiveCompletion,
    safe_w: usize,
    max_rows: usize,
    palette: Palette,
) -> Vec<Line<'static>> {
    if max_rows == 0 || comp.items.is_empty() {
        return Vec::new();
    }
    let total = comp.items.len();
    let selected = comp.selected.min(total - 1);

    let (cap, show_footer) = if total <= max_rows {
        (total, false)
    } else if max_rows >= 2 {
        (max_rows - 1, true)
    } else {
        (1, false)
    };

    let win_start = if total <= cap {
        0
    } else {
        (selected + 1).saturating_sub(cap).min(total - cap)
    };
    let visible = &comp.items[win_start..(win_start + cap).min(total)];

    let max_label_cap = (safe_w / 2).clamp(8, 28);
    let label_col = visible
        .iter()
        .map(|i| display_width(&i.label))
        .max()
        .unwrap_or(8)
        .clamp(8, max_label_cap);

    let selected_label_style = if palette.color {
        palette.cyan_bold().add_modifier(Modifier::UNDERLINED)
    } else {
        Style::default()
    };

    let mut out = Vec::with_capacity(max_rows);
    for (offset, item) in visible.iter().enumerate() {
        let abs_idx = win_start + offset;
        let is_selected = abs_idx == selected;
        let marker = if is_selected { "▸ " } else { "  " };
        let marker_style = if is_selected {
            palette.cyan_bold()
        } else {
            palette.dim()
        };

        let label_clean = truncate_display_width(&single_line(&item.label), label_col);
        let label_w = display_width(&label_clean);
        let pad = " ".repeat(label_col.saturating_sub(label_w));
        let label_style = if item.hint_only {
            palette.dim()
        } else if is_selected {
            selected_label_style
        } else {
            palette.plain()
        };

        let count_suffix = if total > max_rows && !show_footer {
            format!(" ({}/{total})", selected + 1)
        } else {
            String::new()
        };
        let suffix_w = display_width(&count_suffix);
        let used = 2 + label_col + 2 + suffix_w;
        let detail_budget = safe_w.saturating_sub(used);
        let detail_clean = if detail_budget > 0 && !item.detail.is_empty() {
            format!(
                "  {}",
                truncate_display_width(&single_line(&item.detail), detail_budget)
            )
        } else {
            String::new()
        };
        let detail_style = if is_selected && !item.hint_only {
            palette.plain()
        } else {
            palette.dim()
        };

        let mut spans = vec![
            Span::styled(marker.to_string(), marker_style),
            Span::styled(label_clean, label_style),
            Span::raw(pad),
        ];
        if !detail_clean.is_empty() {
            spans.push(Span::styled(detail_clean, detail_style));
        }
        if !count_suffix.is_empty() {
            spans.push(Span::styled(count_suffix, palette.dim()));
        }
        out.push(Line::from(spans));
    }

    if show_footer {
        let footer = truncate_display_width(
            &format!("  ↑/↓ 切换 · Tab 补全 · Esc 关闭  {}/{total}", selected + 1),
            safe_w,
        );
        out.push(Line::from(Span::styled(footer, palette.dim())));
    }

    out
}

fn effective_display_model(
    active: &ModelSelection,
    explicit_provider: &Option<String>,
    explicit_model: &Option<String>,
) -> ModelSelection {
    if let Some(p) = explicit_provider {
        ModelSelection {
            provider: p.clone(),
            model: explicit_model.clone().unwrap_or_default(),
            effort: active.effort.clone(),
        }
    } else {
        active.clone()
    }
}

fn infer_bot_id(chat_id: &str) -> String {
    if let Some((prefix, _)) = chat_id.split_once(':')
        && !prefix.is_empty()
    {
        return prefix.to_string();
    }
    "main".to_string()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::inline_term::VirtualTerminal;

    #[test]
    fn user_echo_styles_all_rows_and_separates_subsequent_turns() {
        let palette = Palette::new(true);
        let message = format!("{}\n下一行", "中".repeat(8));
        let mut lines = Vec::new();
        append_user_echo(&mut lines, &message, false, 20, palette);
        assert_eq!(
            lines
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
            format!("\nyou> {}\n     中\n     下一行\n", "中".repeat(7)),
        );
        for line in &lines[1..4] {
            assert_eq!(line.spans.last().unwrap().style, palette.user_text());
        }

        lines.clear();
        append_user_echo(&mut lines, "下一轮", true, 20, palette);
        assert_eq!(
            lines
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
            format!("\n{}\n\nyou> 下一轮\n", "┄".repeat(20)),
        );
        assert_eq!(lines[1].spans[0].style, palette.turn_separator());

        lines.clear();
        append_user_echo(&mut lines, &message, true, 20, Palette::new(false));
        assert!(
            lines
                .iter()
                .flat_map(|line| &line.spans)
                .all(|span| span.style == Style::default())
        );
    }

    #[test]
    fn redraw_frame_syncs_tty_shrink_before_spinner_tick_and_dedups_single_line_reply() {
        let now = Instant::now();
        let palette = Palette::new(false);
        let editor = InputEditor::new();
        let sources = CompletionSources::default();
        let model = ModelSelection {
            provider: "codex".into(),
            model: "gpt-6.2-sol".into(),
            effort: String::new(),
        };
        let ws_state = WsConnectionState::Connected;

        let mut vt = VirtualTerminal::new(200, 20);
        let mut term = InlineTerminal::new(Vec::<u8>::new(), 200, 20, false);
        let mut pending: Vec<Line<'static>> = vec![Line::from("you> 当前在哪个分支？")];

        let mut turn = ActiveTurn {
            client_msg_id: "m1".into(),
            turn_id: Some("t1".into()),
            renderer: ActiveTurnRenderer::new(
                palette,
                ThinkingMode::Summary,
                "codex".into(),
                "gpt-6.2-sol".into(),
                false,
                now,
            ),
            cancelling: false,
            reply_buf: String::new(),
        };

        let mk = |seq, kind: &str, payload| ChatEventRecord {
            seq,
            chat_id: "default".into(),
            turn_id: Some("t1".into()),
            kind: kind.into(),
            payload,
            created_at: None,
        };

        // 1. Cold-start turn renders spinner + 199-col divider + prompt at cols=200.
        turn.renderer.handle_event(
            &mk(1, "turn_status", json!({"status": "running", "phase": "starting", "session_state": "cold_start"})),
            200,
            now,
        );
        let empty_approvals = VecDeque::new();
        redraw_frame(
            &mut term,
            Some((200, 20)),
            &mut pending,
            Some(&turn),
            &empty_approvals,
            &editor,
            &sources,
            &model,
            &ws_state,
            ThinkingMode::Summary,
            false,
            palette,
            now,
        )
        .unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));
        assert!(vt.all_visible_text().contains("正在连接 codex"));

        // 2. PTY shrinks 200 -> 161 BEFORE Event::Resize arrives; 80ms spinner_ticker fires.
        vt.resize_reflow(161, 20);
        turn.renderer.tick_spinner();
        redraw_frame(
            &mut term,
            Some((161, 20)),
            &mut pending,
            Some(&turn),
            &empty_approvals,
            &editor,
            &sources,
            &model,
            &ws_state,
            ThinkingMode::Summary,
            false,
            palette,
            now,
        )
        .unwrap();
        assert_eq!(term.size(), (161, 20));
        vt.feed(&std::mem::take(term.writer_mut()));

        // 3. Model streams a single line without `\n`, then turn_done carries full reply_md.
        let u1 = turn
            .renderer
            .handle_event(&mk(2, "delta", json!({"text": "当前分支是 `模型选择`。"})), 161, now);
        pending.extend(u1.committed_lines);
        redraw_frame(
            &mut term,
            Some((161, 20)),
            &mut pending,
            Some(&turn),
            &empty_approvals,
            &editor,
            &sources,
            &model,
            &ws_state,
            ThinkingMode::Summary,
            false,
            palette,
            now,
        )
        .unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));

        let u_done = turn.renderer.handle_event(
            &mk(
                3,
                "turn_done",
                json!({
                    "status": "succeeded",
                    "reply_md": "当前分支是 `模型选择`。",
                    "provider": "codex",
                    "model": "gpt-6.2-sol",
                    "duration_ms": 1500
                }),
            ),
            161,
            now,
        );
        pending.extend(u_done.committed_lines);
        redraw_frame(
            &mut term,
            Some((161, 20)),
            &mut pending,
            None,
            &empty_approvals,
            &editor,
            &sources,
            &model,
            &ws_state,
            ThinkingMode::Summary,
            false,
            palette,
            now,
        )
        .unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));

        let final_text = vt.all_visible_text();
        assert!(
            !final_text.contains("正在连接"),
            "old spinner stranded left/above assistant reply:\n{final_text}"
        );
        assert_eq!(
            final_text.matches("当前分支是 `模型选择`。").count(),
            1,
            "single-line reply duplicated:\n{final_text}"
        );
        assert!(
            final_text
                .lines()
                .any(|l| l == "assistant> 当前分支是 `模型选择`。"),
            "assistant reply should start cleanly at column 0:\n{final_text}"
        );
    }

    #[test]
    fn viewport_renders_completion_popup_scroll_badge_and_respects_short_terminal() {
        let now = Instant::now();
        let palette = Palette::new(false);
        let sources = CompletionSources::default();
        let model = ModelSelection {
            provider: "codex".into(),
            model: "gpt-6.2-sol".into(),
            effort: String::new(),
        };
        let ws_state = WsConnectionState::Connected;

        // Typing `/` has > 6 commands -> popup capped at 6 rows (5 items + 1 scroll indicator).
        let mut editor = InputEditor::new();
        editor.insert_str("/");
        editor.popup_next(&sources);
        editor.popup_next(&sources);

        let empty_approvals = VecDeque::new();
        let (vp, cursor) = build_viewport(
            None,
            &empty_approvals,
            &editor,
            &sources,
            &model,
            &ws_state,
            ThinkingMode::Summary,
            false,
            80,
            24,
            palette,
            now,
        );
        // 6 popup rows + 1 divider + 1 input row = 8 rows.
        assert_eq!(vp.len(), 8);
        assert_eq!(cursor, Some((6, 7)));
        let rendered: String = vp
            .iter()
            .map(|l| l.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(rendered.contains("3/"), "expected 3/N scroll position in:\n{rendered}");

        // Short terminal (`rows = 8`) compresses popup automatically to `max_total - dock = 5 - 2 = 3` rows.
        let (vp_short, _) = build_viewport(
            None,
            &empty_approvals,
            &editor,
            &sources,
            &model,
            &ws_state,
            ThinkingMode::Summary,
            false,
            80,
            8,
            palette,
            now,
        );
        assert_eq!(vp_short.len(), 5, "viewport must stay within rows - 3 on short terminal");
    }

    #[test]
    fn viewport_multiline_cjk_input_tracks_cursor_and_line_badge() {
        let now = Instant::now();
        let palette = Palette::new(false);
        let sources = CompletionSources::default();
        let model = ModelSelection {
            provider: "codex".into(),
            model: "gpt-6.2-sol".into(),
            effort: String::new(),
        };
        let ws_state = WsConnectionState::Connected;

        // Width 20 -> safe_w = 19, prompt = 5 (`you> `), input_avail = 14 (7 CJK chars per row).
        let mut editor = InputEditor::new();
        editor.insert_str("第一行\n第二行\n第三行\n第四行\n第五行");
        let empty_approvals = VecDeque::new();
        let (vp, cursor) = build_viewport(
            None,
            &empty_approvals,
            &editor,
            &sources,
            &model,
            &ws_state,
            ThinkingMode::Summary,
            false,
            40,
            20,
            palette,
            now,
        );
        // 1 divider + 4 visible input rows = 5 rows; cursor on last visible row (row 4) after 6-col `第五行` -> x = 5 + 6 = 11.
        assert_eq!(vp.len(), 5);
        assert_eq!(cursor, Some((11, 4)));
        assert!(vp[0].to_string().contains("L5/5"), "expected L5/5 badge in divider: {}", vp[0]);
        assert!(vp[1].to_string().starts_with("you> "), "expected `you> ` input prompt: {}", vp[1]);
    }

    #[test]
    fn process_chat_event_caches_last_reply_md_from_turn_done_or_delta_fallback() {
        let now = Instant::now();
        let palette = Palette::new(false);
        let mut active_model = ModelSelection::default();
        let mut explicit_provider = None;
        let mut explicit_model = None;
        let mut established = false;
        let mut pending = Vec::new();
        let mut last_reply_md: Option<String> = None;

        let mk = |seq, kind: &str, payload| ChatEventRecord {
            seq,
            chat_id: "default".into(),
            turn_id: Some("t1".into()),
            kind: kind.into(),
            payload,
            created_at: None,
        };

        let mut active_turn = Some(ActiveTurn {
            client_msg_id: "m1".into(),
            turn_id: Some("t1".into()),
            renderer: ActiveTurnRenderer::new(
                palette,
                ThinkingMode::Summary,
                "codex".into(),
                "gpt-6.2-sol".into(),
                true,
                now,
            ),
            cancelling: false,
            reply_buf: String::new(),
        });

        let mut approvals = VecDeque::new();
        process_chat_event(
            &mk(1, "delta", json!({"text": "```rs\nfn ok() {}\n```"})),
            "default",
            "main",
            0,
            &mut active_turn,
            &mut approvals,
            &mut last_reply_md,
            &mut active_model,
            &mut explicit_provider,
            &mut explicit_model,
            &mut established,
            &mut pending,
            80,
            palette,
            now,
        );
        let done = process_chat_event(
            &mk(2, "turn_done", json!({"status": "succeeded"})),
            "default",
            "main",
            0,
            &mut active_turn,
            &mut approvals,
            &mut last_reply_md,
            &mut active_model,
            &mut explicit_provider,
            &mut explicit_model,
            &mut established,
            &mut pending,
            80,
            palette,
            now,
        );
        assert!(done);
        assert_eq!(last_reply_md.as_deref(), Some("```rs\nfn ok() {}\n```"));
    }

    #[test]
    fn viewport_input_area_colors_draft_yellow_and_resets_under_no_color() {
        let now = Instant::now();
        let sources = CompletionSources::default();
        let model = ModelSelection::default();
        let mut editor = InputEditor::new();
        editor.insert_str("草稿内容");

        let empty_approvals = VecDeque::new();
        for palette in [Palette::new(true), Palette::new(false)] {
            let (viewport, _) = build_viewport(
                None,
                &empty_approvals,
                &editor,
                &sources,
                &model,
                &WsConnectionState::Connected,
                ThinkingMode::Summary,
                false,
                80,
                24,
                palette,
                now,
            );
            assert_eq!(
                viewport.last().unwrap().spans,
                vec![
                    Span::styled("you> ", palette.user_prompt()),
                    Span::styled("草稿内容", palette.user_text()),
                ],
            );
        }
    }

    #[tokio::test]
    async fn ctrl_l_clears_screen_without_resetting_state_and_clear_blocks_active_turn() {
        let now = Instant::now();
        let palette = Palette::new(false);
        let sources = CompletionSources::default();
        let model = ModelSelection::default();
        let endpoint = EndpointFile {
            port: 1,
            token: "test-token".into(),
            pid: 1,
            generation: 1,
        };
        let client = DaemonClient::new(endpoint.clone()).unwrap();
        let dedup = SeqDeduplicator::new("default", 10);
        let (ws_handle, _ws_rx) = spawn_ws_client(PathBuf::from("/tmp"), endpoint, dedup);
        let cfg = AppConfig {
            chat_id: "default".into(),
            repo_slug: "herdr-bot".into(),
            cwd: PathBuf::from("/tmp"),
            state_dir: PathBuf::from("/tmp"),
            config_dir: PathBuf::from("/tmp"),
            explicit_provider: None,
            explicit_model: None,
            palette,
            poll_tty_size: false,
        };

        let mut editor = InputEditor::new();
        editor.insert_str("草稿保留");
        let mut active_turn = Some(ActiveTurn {
            client_msg_id: "m1".into(),
            turn_id: Some("t1".into()),
            renderer: ActiveTurnRenderer::new(
                palette,
                ThinkingMode::Summary,
                "codex".into(),
                "gpt-5.4".into(),
                true,
                now,
            ),
            cancelling: false,
            reply_buf: String::new(),
        });
        let mut last_ctrl_c = Some(now);
        let mut pending = Vec::new();
        let mut exiting = false;
        let mut running_cmd = false;
        let mut switching_thread = false;
        let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();

        let mut approvals = VecDeque::new();
        // 1. Ctrl+L requests local clear screen + header redraw while keeping editor & active_turn intact.
        let action = handle_key_event(
            KeyEvent::new(KeyCode::Char('l'), KeyModifiers::CONTROL),
            &mut editor,
            &sources,
            Some("prev reply"),
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "herdr-bot",
            Some("herdr-bot"),
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            true,
            true,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        assert!(action.clear_screen_redraw_header);
        assert!(!action.started_turn);
        assert_eq!(editor.text(), "草稿保留");
        assert!(active_turn.is_some());
        assert!(!exiting);
        assert!(!running_cmd);

        // 2. Typing `/clear` + Enter while a turn is active warns immediately and does NOT spawn a command.
        editor.clear();
        editor.insert_str("/clear");
        let action2 = handle_key_event(
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &mut editor,
            &sources,
            Some("prev reply"),
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "herdr-bot",
            Some("herdr-bot"),
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            true,
            true,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        assert!(!action2.clear_screen_redraw_header);
        assert!(!running_cmd);
        assert_eq!(pending.len(), 1);
        assert_eq!(
            pending[0].to_string(),
            "Turn in progress. Run /stop first, then /clear."
        );

        // 3. During async thread switching, Enter preserves user draft and blocks sending to old chat_id.
        active_turn = None;
        running_cmd = true;
        switching_thread = true;
        editor.clear();
        editor.insert_str("切线程后才该发的消息");
        let action3 = handle_key_event(
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &mut editor,
            &sources,
            None,
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "repo-b",
            Some("repo-b"),
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            false,
            false,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        assert!(!action3.started_turn);
        assert!(active_turn.is_none());
        assert_eq!(editor.text(), "切线程后才该发的消息");
        assert!(pending.last().unwrap().to_string().contains("草稿已保留"));

        // 4. Separate display_repo_slug vs persisted thread_scope_repo:
        //    switching to a thread with scope_repo = None keeps thread_scope_repo = None
        //    so POST /v1/chat/send omits scope_repo instead of overwriting DB with startup config.repo_slug!
        assert_eq!(
            resolve_display_repo_slug(Some("target-repo"), "startup-repo"),
            "target-repo"
        );
        assert_eq!(
            resolve_display_repo_slug(Some("  "), "startup-repo"),
            "startup-repo"
        );
        assert_eq!(
            resolve_display_repo_slug(None, "startup-repo"),
            "startup-repo"
        );
        assert_eq!(normalize_thread_scope_repo(None), None);
        assert_eq!(normalize_thread_scope_repo(Some("   ")), None);
        assert_eq!(
            normalize_thread_scope_repo(Some("target-repo")).as_deref(),
            Some("target-repo")
        );

        let unscoped_req = build_send_chat_request(
            "default",
            "m-unscoped".into(),
            "hello home",
            None,
            &None,
            &None,
        );
        assert_eq!(unscoped_req.scope_repo, None);
        let unscoped_json = serde_json::to_value(&unscoped_req).unwrap();
        assert!(
            unscoped_json.get("scope_repo").is_none(),
            "unscoped thread must omit scope_repo on /v1/chat/send: {unscoped_json}"
        );

        let scoped_req = build_send_chat_request(
            "main:topic-b",
            "m-scoped".into(),
            "hello repo-b",
            Some("repo-b"),
            &None,
            &None,
        );
        assert_eq!(scoped_req.scope_repo.as_deref(), Some("repo-b"));

        ws_handle.shutdown();
    }

    #[test]
    fn clear_generation_and_watermark_drop_pre_clear_queued_notifications() {
        let now = Instant::now();
        let palette = Palette::new(false);
        let endpoint = EndpointFile {
            port: 1,
            token: "test-token".into(),
            pid: 1,
            generation: 1,
        };
        let mut client = DaemonClient::new(endpoint).unwrap();
        let mut ws_state = WsConnectionState::Connected;
        let mut active_model = ModelSelection::default();
        let mut explicit_provider = None;
        let mut explicit_model = None;
        let mut established = false;
        let mut pending = Vec::new();
        let mut last_reply_md = None;
        let mut active_turn = None;

        let mk_notice = |seq: u64, text: &str| ChatEventRecord {
            seq,
            chat_id: "default".into(),
            turn_id: None,
            kind: "system_notice".into(),
            payload: json!({ "text": text }),
            created_at: None,
        };

        let (tx, mut rx) = mpsc::unbounded_channel();
        // Queued BEFORE /clear under generation=1 (seq 10 and even a seq 12 from old sub).
        tx.send(WsMessage::Event {
            generation: 1,
            event: mk_notice(10, "old pre-clear notice"),
        })
        .unwrap();
        tx.send(WsMessage::Event {
            generation: 1,
            event: mk_notice(12, "old generation stale notice"),
        })
        .unwrap();
        // Queued AFTER /clear under generation=2 with seq == min_event_seq (11) -> also dropped.
        tx.send(WsMessage::Event {
            generation: 2,
            event: mk_notice(11, "boundary seq notice"),
        })
        .unwrap();
        // Legitimate POST-clear notice under generation=2 with seq 13 -> kept!
        tx.send(WsMessage::Event {
            generation: 2,
            event: mk_notice(13, "fresh post-clear notice"),
        })
        .unwrap();

        let kept = drain_stale_ws_messages(
            &mut rx,
            &mut ws_state,
            &mut client,
            &mut active_model,
            "default",
            2,
            11,
        );
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].seq, 13);

        let mut approvals = VecDeque::new();
        // process_chat_event also directly enforces min_event_seq watermark.
        process_chat_event(
            &mk_notice(11, "must ignore"),
            "default",
            "main",
            11,
            &mut active_turn,
            &mut approvals,
            &mut last_reply_md,
            &mut active_model,
            &mut explicit_provider,
            &mut explicit_model,
            &mut established,
            &mut pending,
            80,
            palette,
            now,
        );
        assert!(pending.is_empty());

        process_chat_event(
            &kept[0],
            "default",
            "main",
            11,
            &mut active_turn,
            &mut approvals,
            &mut last_reply_md,
            &mut active_model,
            &mut explicit_provider,
            &mut explicit_model,
            &mut established,
            &mut pending,
            80,
            palette,
            now,
        );
        assert!(
            pending
                .iter()
                .any(|l| l.to_string().contains("fresh post-clear notice"))
        );
    }

    #[tokio::test]
    async fn send_on_unscoped_thread_omits_scope_repo_instead_of_leaking_startup_repo() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (body_tx, mut body_rx) = mpsc::unbounded_channel::<String>();
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let body_tx = body_tx.clone();
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 4096];
                    let header_end = loop {
                        let Ok(n) = stream.read(&mut buf).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };
                    let header_str = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                    let content_len = header_str
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    while raw.len() < header_end + content_len {
                        let Ok(n) = stream.read(&mut buf).await else {
                            return;
                        };
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buf[..n]);
                    }
                    let first_line = header_str.lines().next().unwrap_or("");
                    if first_line.starts_with("POST /v1/chat/send ") {
                        let body =
                            String::from_utf8_lossy(&raw[header_end..header_end + content_len])
                                .into_owned();
                        let _ = body_tx.send(body);
                        let resp_body = r#"{"ok":true,"turn_id":"t-unscoped"}"#;
                        let resp = format!(
                            "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                            resp_body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else {
                        let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let now = Instant::now();
        let palette = Palette::new(false);
        let endpoint = EndpointFile {
            port,
            token: "test-token".into(),
            pid: 1,
            generation: 1,
        };
        let client = DaemonClient::new(endpoint.clone()).unwrap();
        let dedup = SeqDeduplicator::new("default", 0);
        let (ws_handle, _ws_rx) = spawn_ws_client(PathBuf::from("/tmp"), endpoint, dedup);
        let cfg = AppConfig {
            chat_id: "default".into(),
            repo_slug: "startup-repo".into(),
            cwd: PathBuf::from("/tmp"),
            state_dir: PathBuf::from("/tmp"),
            config_dir: PathBuf::from("/tmp"),
            explicit_provider: None,
            explicit_model: None,
            palette,
            poll_tty_size: false,
        };

        let mut editor = InputEditor::new();
        editor.insert_str("hello unscoped thread");
        let mut active_turn = None;
        let mut last_ctrl_c = None;
        let mut pending = Vec::new();
        let mut exiting = false;
        let mut running_cmd = false;
        let mut switching_thread = false;
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();

        let mut approvals = VecDeque::new();
        let action = handle_key_event(
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &mut editor,
            &CompletionSources::default(),
            None,
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "startup-repo",
            None, // Target thread has NULL scope_repo!
            &cfg,
            &ModelSelection::default(),
            &None,
            &None,
            ThinkingMode::Summary,
            false,
            false,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        assert!(action.started_turn);

        let sent_raw = tokio::time::timeout(Duration::from_secs(3), body_rx.recv())
            .await
            .expect("timed out waiting for /v1/chat/send")
            .expect("missing request body");
        let sent_json: serde_json::Value = serde_json::from_str(&sent_raw).unwrap();
        assert_eq!(sent_json["chat_id"], "default");
        assert_eq!(sent_json["text"], "hello unscoped thread");
        assert!(
            sent_json.get("scope_repo").is_none(),
            "sending on NULL scope_repo thread must NOT leak startup-repo: {sent_json}"
        );
        let _ = tokio::time::timeout(Duration::from_secs(2), cmd_rx.recv()).await;

        ws_handle.shutdown();
        server.abort();
    }

    fn sample_approval(id: &str, allow_session_supported: bool) -> ToolApprovalRequestPayload {
        ToolApprovalRequestPayload {
            approval_id: id.into(),
            request_id: format!("req-{id}"),
            chat_id: "default".into(),
            turn_id: "t-app-1".into(),
            tool_name: "Bash".into(),
            display_name: "Bash".into(),
            summary: "curl -sI https://example.com".into(),
            description: Some("Check headers".into()),
            decision_reason: None,
            rule_key: allow_session_supported
                .then(|| "Bash(curl -sI https://example.com)".to_string()),
            allow_session_supported,
            created_at: now_epoch_ms(),
            expires_at: now_epoch_ms() + 120_000,
        }
    }

    #[test]
    fn osc_status_three_state_transitions() {
        assert_eq!(compute_osc_status(false, false), OscStatus::Idle);
        assert_eq!(compute_osc_status(false, false).as_str(), "idle");
        assert_eq!(compute_osc_status(true, false), OscStatus::Working);
        assert_eq!(compute_osc_status(true, false).as_str(), "working");
        assert_eq!(compute_osc_status(true, true), OscStatus::Blocked);
        assert_eq!(compute_osc_status(true, true).as_str(), "blocked");
        assert_eq!(compute_osc_status(false, true), OscStatus::Blocked);
    }

    #[test]
    fn viewport_approval_card_priority_queue_and_session_rule_visibility() {
        let now = Instant::now();
        let palette = Palette::new(false);
        let sources = CompletionSources::default();
        let model = ModelSelection {
            provider: "claude".into(),
            model: "sonnet".into(),
            effort: String::new(),
        };
        let editor = InputEditor::new();
        let mut turn = ActiveTurn {
            client_msg_id: "m1".into(),
            turn_id: Some("t-app-1".into()),
            renderer: ActiveTurnRenderer::new(
                palette,
                ThinkingMode::Summary,
                "claude".into(),
                "sonnet".into(),
                true,
                now,
            ),
            cancelling: false,
            reply_buf: String::new(),
        };
        turn.renderer.handle_event(
            &ChatEventRecord {
                seq: 1,
                chat_id: "default".into(),
                turn_id: Some("t-app-1".into()),
                kind: "delta".into(),
                payload: json!({"text": "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8"}),
                created_at: None,
            },
            100,
            now,
        );

        let mut approvals = VecDeque::new();
        approvals.push_back(sample_approval("a1", false));
        approvals.push_back(sample_approval("a2", true));

        let (vp, _cursor) = build_viewport(
            Some(&turn),
            &approvals,
            &editor,
            &sources,
            &model,
            &WsConnectionState::Connected,
            ThinkingMode::Summary,
            false,
            100,
            24,
            palette,
            now,
        );
        // Divider + 1 input row = 2 dock rows; above rows must remain <= 8 (max_total=12, dock=2, wait: above_budget = 10, turn live lines capped by remaining_above.min(8)).
        let rendered = vp
            .iter()
            .map(|l| l.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(rendered.contains("(1/2)"), "expected queue count in:\n{rendered}");
        assert!(rendered.contains("Needs you"), "expected Needs you badge in:\n{rendered}");
        assert!(
            !rendered.contains("[a] 本会话放行"),
            "must hide [a] when allow_session_supported=false:\n{rendered}"
        );
        assert!(rendered.contains("y/n 审批"), "expected y/n badge:\n{rendered}");
        // Verify approval card sits directly above the divider.
        let divider_idx = vp
            .iter()
            .position(|l| l.to_string().contains("Needs you"))
            .unwrap();
        assert!(
            vp[divider_idx - 1].to_string().contains("[y] 允许一次"),
            "expected approval card directly above divider:\n{rendered}"
        );
    }

    #[tokio::test]
    async fn approval_shortcuts_gate_on_empty_editor_modifiers_and_supported_flag() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (body_tx, mut body_rx) = mpsc::unbounded_channel::<String>();
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let body_tx = body_tx.clone();
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 4096];
                    let header_end = loop {
                        let Ok(n) = stream.read(&mut buf).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };
                    let header_str = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                    let content_len = header_str
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    while raw.len() < header_end + content_len {
                        let Ok(n) = stream.read(&mut buf).await else {
                            return;
                        };
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buf[..n]);
                    }
                    let first_line = header_str.lines().next().unwrap_or("");
                    if first_line.starts_with("POST /v1/chat/approvals/decide ") {
                        let body =
                            String::from_utf8_lossy(&raw[header_end..header_end + content_len])
                                .into_owned();
                        let _ = body_tx.send(body);
                        let resp_body = r#"{"ok":true,"approval_id":"a1","decision":"allow_once","already_resolved":false}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                            resp_body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else {
                        let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let now = Instant::now();
        let palette = Palette::new(false);
        let endpoint = EndpointFile {
            port,
            token: "test-token".into(),
            pid: 1,
            generation: 1,
        };
        let client = DaemonClient::new(endpoint.clone()).unwrap();
        let dedup = SeqDeduplicator::new("default", 0);
        let (ws_handle, _ws_rx) = spawn_ws_client(PathBuf::from("/tmp"), endpoint, dedup);
        let cfg = AppConfig {
            chat_id: "default".into(),
            repo_slug: "herdr-bot".into(),
            cwd: PathBuf::from("/tmp"),
            state_dir: PathBuf::from("/tmp"),
            config_dir: PathBuf::from("/tmp"),
            explicit_provider: None,
            explicit_model: None,
            palette,
            poll_tty_size: false,
        };
        let sources = CompletionSources::default();
        let model = ModelSelection::default();
        let mut editor = InputEditor::new();
        let mut active_turn = None;
        let mut approvals = VecDeque::from([sample_approval("a1", false)]);
        let mut last_ctrl_c = None;
        let mut pending = Vec::new();
        let mut exiting = false;
        let mut running_cmd = false;
        let mut switching_thread = false;
        let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();

        // 1. Ctrl+A must NOT approve.
        handle_key_event(
            KeyEvent::new(KeyCode::Char('a'), KeyModifiers::CONTROL),
            &mut editor,
            &sources,
            None,
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "herdr-bot",
            None,
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            false,
            false,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        assert!(body_rx.try_recv().is_err());

        // 2. `a` on unsupported approval warns and does NOT send request.
        handle_key_event(
            KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE),
            &mut editor,
            &sources,
            None,
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "herdr-bot",
            None,
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            false,
            false,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        assert!(pending.last().unwrap().to_string().contains("不支持本会话放行"));
        assert!(body_rx.try_recv().is_err());

        // 3. Non-empty editor inserts `y` instead of approving.
        editor.insert_str("x");
        handle_key_event(
            KeyEvent::new(KeyCode::Char('y'), KeyModifiers::NONE),
            &mut editor,
            &sources,
            None,
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "herdr-bot",
            None,
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            false,
            false,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        assert_eq!(editor.text(), "xy");
        assert!(body_rx.try_recv().is_err());

        // 4. Empty editor + `y` without modifiers sends allow_once.
        editor.clear();
        handle_key_event(
            KeyEvent::new(KeyCode::Char('y'), KeyModifiers::NONE),
            &mut editor,
            &sources,
            None,
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "herdr-bot",
            None,
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            false,
            false,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        let sent_raw = tokio::time::timeout(Duration::from_secs(3), body_rx.recv())
            .await
            .expect("timed out waiting for decide request")
            .expect("missing decide body");
        let sent_json: serde_json::Value = serde_json::from_str(&sent_raw).unwrap();
        assert_eq!(sent_json["approval_id"], "a1");
        assert_eq!(sent_json["decision"], "allow_once");

        // 5. Supported approval + `a` sends allow_session; `n` sends deny.
        approvals = VecDeque::from([sample_approval("a2", true)]);
        handle_key_event(
            KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE),
            &mut editor,
            &sources,
            None,
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "herdr-bot",
            None,
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            false,
            false,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        let sent_raw2 = tokio::time::timeout(Duration::from_secs(3), body_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let sent_json2: serde_json::Value = serde_json::from_str(&sent_raw2).unwrap();
        assert_eq!(sent_json2["approval_id"], "a2");
        assert_eq!(sent_json2["decision"], "allow_session");

        handle_key_event(
            KeyEvent::new(KeyCode::Char('n'), KeyModifiers::NONE),
            &mut editor,
            &sources,
            None,
            &[],
            &mut active_turn,
            &mut approvals,
            &mut last_ctrl_c,
            &mut pending,
            &mut exiting,
            &client,
            &ws_handle,
            "default",
            "main",
            "herdr-bot",
            None,
            &cfg,
            &model,
            &None,
            &None,
            ThinkingMode::Summary,
            false,
            false,
            &mut running_cmd,
            &mut switching_thread,
            &cmd_tx,
            80,
            now,
        )
        .await;
        let sent_raw3 = tokio::time::timeout(Duration::from_secs(3), body_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let sent_json3: serde_json::Value = serde_json::from_str(&sent_raw3).unwrap();
        assert_eq!(sent_json3["approval_id"], "a2");
        assert_eq!(sent_json3["decision"], "deny");

        ws_handle.shutdown();
        server.abort();
    }

    #[test]
    fn process_chat_event_handles_approval_lifecycle_without_active_turn() {
        let now = Instant::now();
        let palette = Palette::new(false);
        let mut active_turn = None;
        let mut approvals = VecDeque::new();
        let mut last_reply_md = None;
        let mut active_model = ModelSelection::default();
        let mut explicit_provider = None;
        let mut explicit_model = None;
        let mut established = false;
        let mut pending = Vec::new();

        let req_ev = ChatEventRecord {
            seq: 1,
            chat_id: "default".into(),
            turn_id: Some("t1".into()),
            kind: "tool_approval_request".into(),
            payload: serde_json::to_value(sample_approval("a1", true)).unwrap(),
            created_at: None,
        };
        process_chat_event(
            &req_ev,
            "default",
            "main",
            0,
            &mut active_turn,
            &mut approvals,
            &mut last_reply_md,
            &mut active_model,
            &mut explicit_provider,
            &mut explicit_model,
            &mut established,
            &mut pending,
            80,
            palette,
            now,
        );
        // Duplicate seq/approval_id is ignored.
        let mut dup_ev = req_ev.clone();
        dup_ev.seq = 2;
        process_chat_event(
            &dup_ev,
            "default",
            "main",
            0,
            &mut active_turn,
            &mut approvals,
            &mut last_reply_md,
            &mut active_model,
            &mut explicit_provider,
            &mut explicit_model,
            &mut established,
            &mut pending,
            80,
            palette,
            now,
        );
        assert_eq!(approvals.len(), 1);

        let res_ev = ChatEventRecord {
            seq: 3,
            chat_id: "default".into(),
            turn_id: Some("t1".into()),
            kind: "tool_approval_resolved".into(),
            payload: json!({
                "approval_id": "a1",
                "request_id": "req-a1",
                "chat_id": "default",
                "turn_id": "t1",
                "tool_name": "Bash",
                "summary": "curl -sI https://example.com",
                "decision": "allow_once",
                "reason": "user",
                "rule_key": "Bash(curl -sI https://example.com)"
            }),
            created_at: None,
        };
        process_chat_event(
            &res_ev,
            "default",
            "main",
            0,
            &mut active_turn,
            &mut approvals,
            &mut last_reply_md,
            &mut active_model,
            &mut explicit_provider,
            &mut explicit_model,
            &mut established,
            &mut pending,
            80,
            palette,
            now,
        );
        assert!(approvals.is_empty());
        assert_eq!(pending.len(), 1);
        assert!(pending[0].to_string().contains('✓'));

        // SafeReadonly and SessionRule auto-allows stay silent in scrollback.
        for (seq, decision, reason) in [
            (4, "allow_once", "safe_readonly"),
            (5, "allow_session", "session_rule"),
        ] {
            let auto_ev = ChatEventRecord {
                seq,
                chat_id: "default".into(),
                turn_id: Some("t1".into()),
                kind: "tool_approval_resolved".into(),
                payload: json!({
                    "approval_id": format!("auto-{seq}"),
                    "request_id": format!("req-{seq}"),
                    "chat_id": "default",
                    "turn_id": "t1",
                    "tool_name": "Bash",
                    "summary": "ls -la",
                    "decision": decision,
                    "reason": reason,
                    "rule_key": null
                }),
                created_at: None,
            };
            process_chat_event(
                &auto_ev,
                "default",
                "main",
                0,
                &mut active_turn,
                &mut approvals,
                &mut last_reply_md,
                &mut active_model,
                &mut explicit_provider,
                &mut explicit_model,
                &mut established,
                &mut pending,
                80,
                palette,
                now,
            );
        }
        assert_eq!(pending.len(), 1, "safe_readonly and session_rule must not spam scrollback");
    }
}
