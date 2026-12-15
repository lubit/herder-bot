use std::collections::{HashMap, HashSet};
use std::time::Instant;

use herdr_bot_protocol::{
    ChatEventRecord, DeltaPayload, ThinkingDeltaPayload, ToolEventPayload, TurnDonePayload,
    TurnStatusPayload,
};
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::markdown::StreamingMarkdown;
use crate::text::{
    Palette, display_width, single_line, strip_vt, truncate_display_width, truncate_styled_line,
    wrap_styled_line,
};
use crate::thinking::{
    ThinkingMode, ThinkingPreviewExtractor, semantic_command_hint, stage_fallback_hint,
};

const BRAILLE_FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_VISIBLE_COMMANDS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandState {
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone)]
struct EphemeralCommand {
    id: Option<String>,
    tool: String,
    summary: String,
    detail: String,
    state: CommandState,
}

#[derive(Debug, Default)]
pub struct TurnUpdate {
    pub committed_lines: Vec<Line<'static>>,
    pub turn_finished: bool,
    pub session_became_established: bool,
    pub dirty: bool,
}

pub struct ActiveTurnRenderer {
    palette: Palette,
    thinking_mode: ThinkingMode,
    provider: String,
    model: String,
    has_established_session: bool,
    started_at: Instant,
    spinner_index: usize,
    phase: TurnStatusPayload,
    received_server_status: bool,
    cancelling: bool,

    // Ephemeral command_execution tracker (wiped on assistant reply).
    ephemeral_commands: Vec<EphemeralCommand>,
    cleared_command_ids: HashSet<String>,
    cleared_anonymous_counts: HashMap<String, usize>,

    // Active tools across both ephemeral and permanent tools for spinner status.
    active_tools: Vec<(String, String)>,
    had_tool_activity: bool,

    // Ephemeral thinking preview (Summary mode) + permanent thinking buffer (On mode).
    thinking_preview: ThinkingPreviewExtractor,
    thinking_on_header_emitted: bool,
    thinking_on_line_buf: String,

    // Streaming Markdown reply engine.
    markdown: StreamingMarkdown,
    buffered_notices: Vec<Vec<Line<'static>>>,
}

impl ActiveTurnRenderer {
    pub fn new(
        palette: Palette,
        thinking_mode: ThinkingMode,
        provider: String,
        model: String,
        has_established_session: bool,
        now: Instant,
    ) -> Self {
        Self {
            palette,
            thinking_mode,
            provider,
            model,
            has_established_session,
            started_at: now,
            spinner_index: 0,
            phase: TurnStatusPayload {
                status: "running".to_string(),
                phase: "sending".to_string(),
                ..TurnStatusPayload::default()
            },
            received_server_status: false,
            cancelling: false,
            ephemeral_commands: Vec::new(),
            cleared_command_ids: HashSet::new(),
            cleared_anonymous_counts: HashMap::new(),
            active_tools: Vec::new(),
            had_tool_activity: false,
            thinking_preview: ThinkingPreviewExtractor::new(),
            thinking_on_header_emitted: false,
            thinking_on_line_buf: String::new(),
            markdown: StreamingMarkdown::new(palette),
            buffered_notices: Vec::new(),
        }
    }

    pub fn set_thinking_mode(&mut self, mode: ThinkingMode) {
        self.thinking_mode = mode;
    }

    pub fn tick_spinner(&mut self) {
        self.spinner_index = (self.spinner_index + 1) % BRAILLE_FRAMES.len();
    }

    pub fn is_replying_mid_line(&self) -> bool {
        self.markdown.has_pending_output()
    }

    /// Marks the active turn as cancelling, clearing ephemeral command/thinking blocks cleanly.
    pub fn mark_cancelling(&mut self, width: usize) -> Vec<Line<'static>> {
        self.cancelling = true;
        let mut out = Vec::new();
        self.clear_ephemeral_region();
        self.flush_thinking_on(width, &mut out);
        out.extend(self.markdown.flush(width));
        out.push(Line::from(Span::styled(
            "正在取消当前回复…".to_string(),
            self.palette.dim(),
        )));
        out
    }

    /// Either commits an async notice immediately or buffers it if a reply sentence is mid-line.
    pub fn push_async_notice(&mut self, lines: Vec<Line<'static>>) -> Vec<Line<'static>> {
        if self.is_replying_mid_line() {
            self.buffered_notices.push(lines);
            Vec::new()
        } else {
            lines
        }
    }

    pub fn handle_event(
        &mut self,
        event: &ChatEventRecord,
        width: usize,
        now: Instant,
    ) -> TurnUpdate {
        let mut update = TurnUpdate::default();

        match event.kind.as_str() {
            "turn_status" => {
                if let Ok(status) = serde_json::from_value::<TurnStatusPayload>(event.payload.clone()) {
                    self.received_server_status = true;
                    if let Some(p) = status.provider.as_deref().filter(|s| !s.trim().is_empty()) {
                        self.provider = single_line(p);
                    }
                    if let Some(m) = status.model.as_deref().filter(|s| !s.trim().is_empty()) {
                        self.model = single_line(m);
                    }
                    if status.session_reused == Some(true)
                        || matches!(status.session_state.as_deref(), Some("reused" | "ready"))
                    {
                        self.has_established_session = true;
                        update.session_became_established = true;
                    }
                    if status.phase == "thinking" && self.markdown.has_pending_output() {
                        update.committed_lines.extend(self.markdown.flush(width));
                    }
                    self.phase = status;
                    update.dirty = true;
                }
            }
            "thinking_delta" => {
                if let Ok(td) = serde_json::from_value::<ThinkingDeltaPayload>(event.payload.clone())
                    && !td.text.is_empty()
                {
                    self.has_established_session = true;
                    update.session_became_established = true;
                    if self.markdown.has_pending_output() {
                        update.committed_lines.extend(self.markdown.flush(width));
                    }
                    if self.phase.phase != "thinking" && self.active_tools.is_empty() {
                        self.phase.phase = "thinking".to_string();
                    }
                    match self.thinking_mode {
                        ThinkingMode::Summary => {
                            if self.thinking_preview.push(&td.text, now) {
                                update.dirty = true;
                            }
                        }
                        ThinkingMode::On => {
                            self.push_thinking_on(&td.text, width, &mut update.committed_lines);
                            update.dirty = true;
                        }
                        ThinkingMode::Off => {
                            update.dirty = true;
                        }
                    }
                }
            }
            "tool_event" => {
                if let Ok(tool_ev) = serde_json::from_value::<ToolEventPayload>(event.payload.clone()) {
                    let ephemeral = tool_ev.is_ephemeral_command();
                    if ephemeral && (self.cancelling || !self.upsert_ephemeral_command(&tool_ev)) {
                        return update;
                    }
                    self.has_established_session = true;
                    update.session_became_established = true;
                    self.had_tool_activity = true;
                    self.flush_thinking_on(width, &mut update.committed_lines);
                    if self.markdown.has_pending_output() {
                        update.committed_lines.extend(self.markdown.flush(width));
                    }

                    let tool_name = single_line(tool_ev.display_tool_name());
                    let tool_key = tool_ev
                        .id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| tool_name.clone());

                    if tool_ev.state == "running" {
                        if !self.active_tools.iter().any(|(k, _)| k == &tool_key) {
                            self.active_tools.push((tool_key.clone(), tool_name.clone()));
                        }
                        self.phase.phase = "tool".to_string();
                    } else {
                        self.active_tools.retain(|(k, _)| k != &tool_key);
                        if self.active_tools.is_empty() && !self.cancelling {
                            self.phase.phase = "thinking".to_string();
                        }
                    }

                    if !ephemeral {
                        let permanent = format_permanent_tool_event(&tool_ev, width, self.palette);
                        update.committed_lines.extend(permanent);
                    }
                    update.dirty = true;
                }
            }
            "delta" => {
                if let Ok(delta) = serde_json::from_value::<DeltaPayload>(event.payload.clone())
                    && !delta.text.is_empty()
                {
                    self.has_established_session = true;
                    update.session_became_established = true;
                    // Requirements 1 & 2: the moment assistant begins replying, wipe
                    // ephemeral command_execution rows and thinking summary completely!
                    self.clear_ephemeral_region();
                    self.flush_thinking_on(width, &mut update.committed_lines);
                    self.phase.phase = "streaming".to_string();
                    update
                        .committed_lines
                        .extend(self.markdown.push(&delta.text, width));
                    update.dirty = true;
                }
            }
            "turn_done" => {
                let done = serde_json::from_value::<TurnDonePayload>(event.payload.clone())
                    .unwrap_or_default();
                self.active_tools.clear();
                self.clear_ephemeral_region();
                self.flush_thinking_on(width, &mut update.committed_lines);

                if !self.markdown.has_started_reply()
                    && let Some(reply) = done.reply_md.as_deref().filter(|s| !s.is_empty())
                {
                    update.committed_lines.extend(self.markdown.push(reply, width));
                }
                update.committed_lines.extend(self.markdown.flush(width));

                if let Some(err) = done.error.as_deref().filter(|s| !s.trim().is_empty()) {
                    let clean_err = strip_vt(err);
                    let err_line = Line::from(vec![
                        Span::styled("Error: ".to_string(), self.palette.red_bold()),
                        Span::styled(clean_err, self.palette.red()),
                    ]);
                    update.committed_lines.extend(wrap_styled_line(
                        &err_line,
                        width.max(8),
                        "  ",
                        self.palette.red(),
                    ));
                }
                if !done.status.is_empty() && done.status != "succeeded" {
                    update.committed_lines.push(Line::from(Span::styled(
                        format!("[{}]", single_line(&done.status)),
                        self.palette.yellow(),
                    )));
                }
                if let Some(footer) = format_turn_footer(&done, self.palette) {
                    update.committed_lines.push(footer);
                }
                for notice in self.buffered_notices.drain(..) {
                    update.committed_lines.extend(notice);
                }
                update.turn_finished = true;
                update.dirty = true;
            }
            _ => {}
        }

        update
    }

    /// Renders all lines belonging to the active turn inside the bottom dynamic inline viewport:
    /// `[active_md_preview] + [ephemeral_command_rows (<=4)] + [thinking_summary (<=2)] + [spinner]`
    /// Every returned line is strictly clamped to `<= width - 1` so 1 logical line = 1 physical row.
    pub fn render_live_lines(
        &self,
        width: usize,
        max_rows: usize,
        now: Instant,
    ) -> Vec<Line<'static>> {
        if max_rows == 0 {
            return Vec::new();
        }
        let safe_w = width.saturating_sub(1).max(1);
        let mut lines: Vec<Line<'static>> = Vec::new();

        // 1. Live preview of any streaming incomplete Markdown line / pending table.
        let md_preview = self.markdown.active_preview(safe_w);

        // 2. Spinner line (always reserved as the bottom-most live line unless streaming text only).
        let spinner_line = if self.cancelling {
            None
        } else {
            Some(self.render_spinner_line(safe_w, now))
        };
        let spinner_budget = usize::from(spinner_line.is_some());

        // Remaining rows above spinner for preview + ephemeral commands + thinking summary.
        let mut remaining = max_rows.saturating_sub(spinner_budget);

        // Include streaming markdown active tail first (at most 2 lines so viewport stays compact).
        if !md_preview.is_empty() && remaining > 0 {
            let take = md_preview.len().min(remaining).min(2);
            let start = md_preview.len() - take;
            for line in &md_preview[start..] {
                lines.push(truncate_styled_line(line, safe_w));
            }
            remaining = remaining.saturating_sub(take);
        }

        // Ephemeral command_execution rows (up to MAX_VISIBLE_COMMANDS = 4).
        if !self.ephemeral_commands.is_empty() && remaining > 0 {
            let cmd_lines = self.render_command_lines(safe_w, remaining.min(MAX_VISIBLE_COMMANDS));
            remaining = remaining.saturating_sub(cmd_lines.len());
            lines.extend(cmd_lines);
        }

        // Ephemeral thinking summary (1-2 lines) when in Summary mode and not currently streaming reply text.
        if self.thinking_mode == ThinkingMode::Summary
            && !self.cancelling
            && self.phase.phase != "streaming"
            && remaining > 0
        {
            let think_budget = remaining.min(2);
            let preview_lines = self.thinking_preview.lines(think_budget);
            if !preview_lines.is_empty() {
                for (idx, text) in preview_lines.into_iter().enumerate() {
                    let prefix = if idx == 0 { "  思考 · " } else { "         " };
                    let avail = safe_w.saturating_sub(display_width(prefix));
                    let body = truncate_display_width(&text, avail);
                    lines.push(Line::from(vec![
                        Span::styled(prefix.to_string(), self.palette.dim()),
                        Span::styled(body, self.palette.thinking()),
                    ]));
                }
            } else if let Some(hint) = self.stage_hint() {
                let prefix = "  思考 · ";
                let avail = safe_w.saturating_sub(display_width(prefix));
                let body = truncate_display_width(&hint, avail);
                lines.push(Line::from(vec![
                    Span::styled(prefix.to_string(), self.palette.dim()),
                    Span::styled(body, self.palette.thinking()),
                ]));
            }
        }

        // Spinner line at the bottom of the turn section.
        if let Some(sp) = spinner_line
            && (!self.markdown.has_pending_output() || self.phase.phase != "streaming")
        {
            lines.push(sp);
        }

        lines
    }

    fn stage_hint(&self) -> Option<String> {
        if self.thinking_preview.has_delta() {
            return None;
        }
        let running = self
            .ephemeral_commands
            .iter()
            .rfind(|cmd| cmd.state == CommandState::Running);
        if let Some(command) = running {
            let hint = semantic_command_hint(&command.summary).or_else(|| {
                let latest = self.ephemeral_commands.last()?;
                semantic_command_hint(&latest.summary)
            });
            if let Some(hint) = hint {
                return Some(hint.to_owned());
            }
        }
        let active_tool = self.active_tools.last().map(|(_, n)| n.as_str());
        stage_fallback_hint(
            &self.phase.phase,
            running.is_some(),
            self.had_tool_activity,
            active_tool,
        )
    }

    fn clear_ephemeral_region(&mut self) {
        for cmd in self.ephemeral_commands.drain(..) {
            if cmd.state == CommandState::Running {
                let key = cmd.id.as_ref().unwrap_or(&cmd.tool);
                self.active_tools.retain(|(active_key, _)| active_key != key);
            }
            if let Some(id) = cmd.id {
                self.cleared_command_ids.insert(id);
            } else if cmd.state == CommandState::Running {
                *self.cleared_anonymous_counts.entry(cmd.tool).or_insert(0) += 1;
            }
        }
        self.thinking_preview.reset();
        self.had_tool_activity = false;
    }

    /// Returns whether the event belongs to the current ephemeral region.
    fn upsert_ephemeral_command(&mut self, ev: &ToolEventPayload) -> bool {
        let id = ev
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let state = match ev.state.as_str() {
            "done" => CommandState::Done,
            "error" => CommandState::Error,
            _ => CommandState::Running,
        };

        let tool = single_line(ev.display_tool_name());
        let summary = ev.summary.as_deref().map(single_line).unwrap_or_default();
        let detail = ev.detail.as_deref().map(single_line).unwrap_or_default();

        // Never resurrect a command whose ephemeral block was already cleared on assistant output.
        if state != CommandState::Running
            && let Some(ref cid) = id
            && self.cleared_command_ids.contains(cid)
        {
            return false;
        }

        // Update in-place by `id`.
        if let Some(ref cid) = id {
            if let Some(existing) = self
                .ephemeral_commands
                .iter_mut()
                .find(|c| c.id.as_deref() == Some(cid.as_str()))
            {
                existing.state = state;
                if !summary.is_empty() {
                    existing.summary = summary;
                }
                if !detail.is_empty() {
                    existing.detail = detail;
                }
                return true;
            }
        } else if state != CommandState::Running {
            // Without an ID, match the most recent running command with the same tool name.
            if let Some(existing) = self
                .ephemeral_commands
                .iter_mut()
                .rev()
                .find(|c| c.id.is_none() && c.tool == tool && c.state == CommandState::Running)
            {
                existing.state = state;
                if !summary.is_empty() {
                    existing.summary = summary;
                }
                if !detail.is_empty() {
                    existing.detail = detail;
                }
                return true;
            }
            // If an anonymous running command was already cleared on reply, suppress its late completion.
            if let Some(count) = self.cleared_anonymous_counts.get_mut(&tool)
                && *count > 0
            {
                *count -= 1;
                return false;
            }
        }

        // If a brand new running command somehow reuses an old ID, allow it cleanly.
        if let Some(ref cid) = id {
            self.cleared_command_ids.remove(cid);
        }
        self.ephemeral_commands.push(EphemeralCommand {
            id,
            tool,
            summary,
            detail,
            state,
        });
        true
    }

    fn render_command_lines(&self, safe_w: usize, max_rows: usize) -> Vec<Line<'static>> {
        if max_rows == 0 || self.ephemeral_commands.is_empty() {
            return Vec::new();
        }
        let total = self.ephemeral_commands.len();
        let selected_indices: Vec<usize> = if total <= max_rows {
            (0..total).collect()
        } else {
            // Prioritize all currently running commands + most recent completed commands.
            let mut running: Vec<usize> = self
                .ephemeral_commands
                .iter()
                .enumerate()
                .filter(|(_, c)| c.state == CommandState::Running)
                .map(|(i, _)| i)
                .collect();
            let slots_for_cmds = max_rows.saturating_sub(1).max(1);
            if running.len() > slots_for_cmds {
                running = running[running.len() - slots_for_cmds..].to_vec();
            }
            let mut picked = running;
            let remaining = slots_for_cmds.saturating_sub(picked.len());
            if remaining > 0 {
                let mut done_recent: Vec<usize> = self
                    .ephemeral_commands
                    .iter()
                    .enumerate()
                    .filter(|(_, c)| c.state != CommandState::Running)
                    .map(|(i, _)| i)
                    .rev()
                    .take(remaining)
                    .collect();
                done_recent.reverse();
                picked.extend(done_recent);
                picked.sort_unstable();
            }
            picked
        };

        let hidden = total.saturating_sub(selected_indices.len());
        let mut out = Vec::new();

        if hidden > 0 && max_rows >= 2 {
            out.push(Line::from(Span::styled(
                truncate_display_width(&format!("  … (+{hidden} 条命令)"), safe_w),
                self.palette.dim(),
            )));
        }

        for idx in selected_indices {
            let cmd = &self.ephemeral_commands[idx];
            out.push(self.format_ephemeral_command(cmd, safe_w));
        }

        out
    }

    fn format_ephemeral_command(&self, cmd: &EphemeralCommand, safe_w: usize) -> Line<'static> {
        let (glyph, glyph_style) = match cmd.state {
            CommandState::Running => ("  ▸ ", self.palette.cyan()),
            CommandState::Done => ("  ✓ ", self.palette.green()),
            CommandState::Error => ("  ✗ ", self.palette.red()),
        };
        let label = if cmd.tool == "command_execution" {
            "cmd"
        } else {
            cmd.tool.as_str()
        };
        let body_text = match cmd.state {
            CommandState::Error => {
                if !cmd.detail.is_empty() {
                    format!("{}: {}", cmd.summary, cmd.detail)
                } else {
                    cmd.summary.clone()
                }
            }
            _ => cmd.summary.clone(),
        };

        let prefix_w = display_width(glyph) + display_width(label);
        if body_text.is_empty() || safe_w <= prefix_w + 2 {
            let line = Line::from(vec![
                Span::styled(glyph.to_string(), glyph_style),
                Span::styled(label.to_string(), self.palette.dim()),
            ]);
            return truncate_styled_line(&line, safe_w);
        }

        let sep = if cmd.state == CommandState::Done {
            " · "
        } else {
            " "
        };
        let avail = safe_w.saturating_sub(prefix_w + display_width(sep));
        let truncated_body = truncate_display_width(&body_text, avail);
        let body_style = if cmd.state == CommandState::Error {
            self.palette.red()
        } else {
            self.palette.dim()
        };
        Line::from(vec![
            Span::styled(glyph.to_string(), glyph_style),
            Span::styled(label.to_string(), glyph_style),
            Span::styled(sep.to_string(), self.palette.dim()),
            Span::styled(truncated_body, body_style),
        ])
    }

    fn render_spinner_line(&self, safe_w: usize, now: Instant) -> Line<'static> {
        let frame = BRAILLE_FRAMES[self.spinner_index % BRAILLE_FRAMES.len()];
        let elapsed = now.saturating_duration_since(self.started_at).as_secs_f64();
        let elapsed_str = if elapsed >= 0.2 {
            format!(" {elapsed:.1}s")
        } else {
            String::new()
        };
        let label = self.phase_label();
        let reserved = display_width(frame) + 1 + display_width(&elapsed_str);
        let avail = safe_w.saturating_sub(reserved).max(4);
        let clean_label = truncate_display_width(&label, avail);

        let mut spans = vec![
            Span::styled(frame.to_string(), self.palette.cyan()),
            Span::raw(" "),
            Span::styled(clean_label, self.palette.dim()),
        ];
        if !elapsed_str.is_empty() {
            spans.push(Span::styled(elapsed_str, self.palette.dim()));
        }
        Line::from(spans)
    }

    pub fn phase_label(&self) -> String {
        let engine = if self.model.is_empty() {
            if self.provider.is_empty() {
                "auto".to_string()
            } else {
                self.provider.clone()
            }
        } else {
            format!("{}/{}", self.provider, self.model)
        };
        let mem_suffix = match self.phase.recalled_count {
            Some(n) if n > 0 => format!(" (记忆 {n})"),
            _ => String::new(),
        };

        if !self.received_server_status || self.phase.phase == "sending" {
            return format!("发送中 · {engine}…");
        }
        if self.phase.phase == "recalling" {
            return format!("检索记忆中…{mem_suffix}");
        }
        if self.phase.phase == "starting" {
            if self.phase.is_connecting(self.has_established_session) {
                let verb = if self.phase.session_state.as_deref() == Some("restarting") {
                    "正在重连"
                } else {
                    "正在连接"
                };
                return format!("{verb} {engine}…{mem_suffix}");
            }
            return format!("正在思考 · {engine}…{mem_suffix}");
        }
        if self.phase.phase == "tool" {
            let tool_label = if let Some((_, last_name)) = self.active_tools.last() {
                if self.active_tools.len() > 1 {
                    format!("工具 {last_name} (+{})", self.active_tools.len() - 1)
                } else {
                    format!("工具 {last_name}")
                }
            } else {
                "调用工具".to_string()
            };
            return format!("{tool_label} · {engine}…{mem_suffix}");
        }
        if self.phase.phase == "thinking" {
            return format!("正在思考 · {engine}…{mem_suffix}");
        }
        format!("正在生成回复 · {engine}…{mem_suffix}")
    }

    fn push_thinking_on(&mut self, delta: &str, width: usize, out: &mut Vec<Line<'static>>) {
        if !self.thinking_on_header_emitted {
            self.thinking_on_header_emitted = true;
            out.push(Line::from(Span::styled(
                "thinking>".to_string(),
                self.palette.dim(),
            )));
        }
        let cleaned = strip_vt(delta);
        for ch in cleaned.chars() {
            if ch == '\n' {
                let text = std::mem::take(&mut self.thinking_on_line_buf);
                let line = Line::from(vec![
                    Span::styled("│ ".to_string(), self.palette.dim()),
                    Span::styled(text, self.palette.thinking()),
                ]);
                out.extend(wrap_styled_line(
                    &line,
                    width.max(8),
                    "│ ",
                    self.palette.dim(),
                ));
            } else {
                self.thinking_on_line_buf.push(ch);
            }
        }
    }

    fn flush_thinking_on(&mut self, width: usize, out: &mut Vec<Line<'static>>) {
        if !self.thinking_on_line_buf.is_empty() {
            let text = std::mem::take(&mut self.thinking_on_line_buf);
            let line = Line::from(vec![
                Span::styled("│ ".to_string(), self.palette.dim()),
                Span::styled(text, self.palette.thinking()),
            ]);
            out.extend(wrap_styled_line(
                &line,
                width.max(8),
                "│ ",
                self.palette.dim(),
            ));
        }
        self.thinking_on_header_emitted = false;
    }
}

pub fn format_permanent_tool_event(
    ev: &ToolEventPayload,
    width: usize,
    palette: Palette,
) -> Vec<Line<'static>> {
    let tool = single_line(ev.display_tool_name());
    let summary = ev.summary.as_deref().map(single_line).unwrap_or_default();
    let detail = ev.detail.as_deref().map(single_line).unwrap_or_default();

    let line = match ev.state.as_str() {
        "error" => {
            let err_text = if !detail.is_empty() { detail } else { summary };
            let text = if err_text.is_empty() {
                format!("  ✗ {tool}")
            } else {
                format!("  ✗ {tool}: {err_text}")
            };
            Line::from(Span::styled(text, palette.red()))
        }
        "done" => {
            let mut spans = vec![Span::styled(format!("  ✓ {tool}"), palette.green())];
            if !summary.is_empty() {
                spans.push(Span::styled(format!(" · {summary}"), palette.dim()));
            }
            Line::from(spans)
        }
        _ => {
            let mut spans = vec![Span::styled(format!("  ▸ {tool}"), palette.cyan())];
            if !summary.is_empty() {
                spans.push(Span::raw(" "));
                spans.push(Span::styled(summary, palette.dim()));
            }
            Line::from(spans)
        }
    };
    wrap_styled_line(&line, width.max(12), "    ", Style::default())
}

pub fn format_turn_footer(done: &TurnDonePayload, palette: Palette) -> Option<Line<'static>> {
    let mut parts = Vec::new();
    if let Some(p) = done.provider.as_deref().map(single_line).filter(|s| !s.is_empty()) {
        parts.push(p);
    }
    if let Some(m) = done.model.as_deref().map(single_line).filter(|s| !s.is_empty()) {
        parts.push(m);
    }
    if let Some(tms) = done.thinking_ms.filter(|&v| v >= 500) {
        parts.push(format!("思考 {:.1}s", tms as f64 / 1000.0));
    }
    if let Some(dms) = done.duration_ms {
        parts.push(format!("{:.1}s", dms as f64 / 1000.0));
    }
    if let Some(rc) = done.recalled_count.filter(|&v| v > 0) {
        parts.push(format!("记忆 {rc}"));
    }
    if parts.is_empty() {
        None
    } else {
        Some(Line::from(Span::styled(
            format!("[{}]", parts.join(" · ")),
            palette.dim(),
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(seq: u64, kind: &str, payload: serde_json::Value) -> ChatEventRecord {
        ChatEventRecord {
            seq,
            chat_id: "default".into(),
            turn_id: Some("turn_1".into()),
            kind: kind.into(),
            payload,
            created_at: None,
        }
    }

    fn plain(lines: &[Line<'_>]) -> Vec<String> {
        lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect::<String>())
            .collect()
    }

    #[test]
    fn ephemeral_commands_and_thinking_clear_completely_on_reply_and_late_events_do_not_resurrect() {
        let now = Instant::now();
        let mut r = ActiveTurnRenderer::new(
            Palette::new(true),
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            true,
            now,
        );

        // Warm reused session must never show "正在连接".
        r.handle_event(
            &ev(
                1,
                "turn_status",
                json!({"status": "running", "phase": "starting", "session_state": "reused", "session_reused": true}),
            ),
            80,
            now,
        );
        assert!(!r.phase_label().contains("正在连接"));
        assert!(r.phase_label().contains("正在思考"));

        // Thinking summary + ephemeral command_execution appear in live region (NOT scrollback).
        let u1 = r.handle_event(
            &ev(2, "thinking_delta", json!({"text": "**Inspecting repo**\nChecking files."})),
            80,
            now,
        );
        assert!(u1.committed_lines.is_empty());

        let u2 = r.handle_event(
            &ev(3, "tool_event", json!({"id": "c1", "tool": "command_execution", "summary": "rg foo src/", "state": "running"})),
            80,
            now,
        );
        assert!(u2.committed_lines.is_empty());
        let live_during = plain(&r.render_live_lines(80, 8, now)).join("\n");
        assert!(live_during.contains("rg foo src/"));
        assert!(live_during.contains("Inspecting repo"));

        // Assistant starts replying -> ephemeral command + thinking immediately vanish!
        let u3 = r.handle_event(&ev(4, "delta", json!({"text": "已完成检查。\n"})), 80, now);
        let committed = plain(&u3.committed_lines).join("\n");
        assert!(committed.contains("assistant> 已完成检查。"));
        assert!(!committed.contains("rg foo src/"));
        assert!(!committed.contains("Inspecting repo"));

        let live_after = plain(&r.render_live_lines(80, 8, now)).join("\n");
        assert!(!live_after.contains("rg foo src/"));
        assert!(!live_after.contains("Inspecting repo"));

        // Late completion event for cleared command c1 MUST NOT resurrect it!
        r.handle_event(
            &ev(5, "tool_event", json!({"id": "c1", "tool": "command_execution", "summary": "rg foo src/", "state": "done"})),
            80,
            now,
        );
        let live_after_late = plain(&r.render_live_lines(80, 8, now)).join("\n");
        assert!(!live_after_late.contains("rg foo src/"));
        assert!(!live_after_late.contains("正在整理工具结果"));
    }

    #[test]
    fn semantic_progress_prefers_running_commands_then_shows_results_processing() {
        let now = Instant::now();
        let mut renderer = ActiveTurnRenderer::new(
            Palette::new(false),
            ThinkingMode::Summary,
            "codex".into(),
            "demo".into(),
            true,
            now,
        );
        let command = |seq, id, summary, state| {
            ev(seq, "tool_event", json!({"id": id, "tool": "command_execution", "summary": summary, "state": state}))
        };

        renderer.handle_event(&command(1, "one", "git status", "running"), 80, now);
        renderer.handle_event(&command(2, "two", "cargo check", "running"), 80, now);
        assert_eq!(renderer.stage_hint().as_deref(), Some("正在运行构建或测试"));
        renderer.handle_event(&command(3, "two", "", "done"), 80, now);
        assert_eq!(renderer.stage_hint().as_deref(), Some("正在检查仓库状态"));
        renderer.handle_event(&command(4, "one", "", "error"), 80, now);
        assert_eq!(renderer.stage_hint().as_deref(), Some("正在整理工具结果…"));
    }

    #[test]
    fn semantic_progress_yields_to_thinking_and_clears_on_reply_cancel_and_finish() {
        let now = Instant::now();
        for end in ["delta", "cancel", "turn_done"] {
            let mut renderer = ActiveTurnRenderer::new(
                Palette::new(false),
                ThinkingMode::Summary,
                "codex".into(),
                "demo".into(),
                true,
                now,
            );
            let tool = |seq, state| {
                ev(seq, "tool_event", json!({"id": "search", "tool": "command_execution", "summary": "rg foo", "state": state}))
            };
            let live = |renderer: &ActiveTurnRenderer| plain(&renderer.render_live_lines(80, 8, now)).join("\n");
            renderer.handle_event(&tool(1, "running"), 80, now);
            renderer.handle_event(&ev(2, "thinking_delta", json!({"text": "\n\n"})), 80, now);
            assert!(live(&renderer).contains("思考 · 正在检索代码与文件"));
            for mode in [ThinkingMode::On, ThinkingMode::Off] {
                renderer.set_thinking_mode(mode);
                assert!(!live(&renderer).contains("正在检索代码与文件"));
            }
            renderer.set_thinking_mode(ThinkingMode::Summary);
            renderer.handle_event(&ev(3, "thinking_delta", json!({"text": "Inspecting matches"})), 80, now);
            assert!(live(&renderer).contains("思考 · Inspecting matches"));
            assert!(!live(&renderer).contains("正在检索代码与文件"));

            let committed = if end == "cancel" {
                renderer.mark_cancelling(80)
            } else {
                let payload = if end == "delta" {
                    json!({"text": "Reply with a pending line"})
                } else {
                    json!({"status": "succeeded", "reply_md": "Reply"})
                };
                renderer.handle_event(&ev(4, end, payload), 80, now).committed_lines
            };
            let late = renderer.handle_event(&tool(5, "done"), 80, now);
            assert!(late.committed_lines.is_empty());
            let visible = plain(&committed).join("\n") + &live(&renderer);
            for old in ["rg foo", "正在检索代码与文件", "Inspecting matches", "正在整理工具结果"] {
                assert!(!visible.contains(old), "{end} left {old} visible");
            }
        }
    }

    #[test]
    fn segmented_reply_prints_assistant_prefix_once_and_wipes_second_command_block() {
        let now = Instant::now();
        let mut r = ActiveTurnRenderer::new(
            Palette::new(false),
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            true,
            now,
        );
        let mut scrollback = Vec::new();

        scrollback.extend(r.handle_event(&ev(1, "delta", json!({"text": "先查一下"})), 80, now).committed_lines);
        // Second segment starts a new command_execution -> first partial text flushes cleanly.
        scrollback.extend(
            r.handle_event(
                &ev(2, "tool_event", json!({"id": "c2", "tool": "command_execution", "summary": "git status", "state": "running"})),
                80,
                now,
            )
            .committed_lines,
        );
        assert!(plain(&r.render_live_lines(80, 8, now)).join("\n").contains("git status"));

        // Second delta clears git status and continues without repeating assistant>.
        scrollback.extend(r.handle_event(&ev(3, "delta", json!({"text": "最终结论。\n"})), 80, now).committed_lines);
        scrollback.extend(
            r.handle_event(
                &ev(4, "turn_done", json!({"status": "succeeded", "provider": "codex", "model": "gpt-6.2-sol", "duration_ms": 1200})),
                80,
                now,
            )
            .committed_lines,
        );

        let text = plain(&scrollback).join("\n");
        assert_eq!(text.matches("assistant>").count(), 1);
        assert!(text.contains("先查一下"));
        assert!(text.contains("最终结论。"));
        assert!(!text.contains("git status"));
    }

    #[test]
    fn permanent_tools_stay_in_scrollback_while_commands_stay_ephemeral() {
        let now = Instant::now();
        let mut r = ActiveTurnRenderer::new(
            Palette::new(false),
            ThinkingMode::Off,
            "gateway".into(),
            "demo".into(),
            true,
            now,
        );
        let u = r.handle_event(
            &ev(1, "tool_event", json!({"id": "r1", "tool": "read_file", "summary": "README.md", "state": "done"})),
            80,
            now,
        );
        assert!(plain(&u.committed_lines).join("\n").contains("✓ read_file · README.md"));
    }

    #[test]
    fn handles_command_overflow_anonymous_tombstone_and_thinking_modes() {
        let now = Instant::now();
        let mut r = ActiveTurnRenderer::new(
            Palette::new(true),
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            false,
            now,
        );

        // Cold start explicitly shows "正在连接", restarting shows "正在重连", ready switches to "正在思考".
        r.handle_event(
            &ev(1, "turn_status", json!({"status": "running", "phase": "starting", "session_state": "cold_start"})),
            80,
            now,
        );
        assert!(r.phase_label().contains("正在连接"));
        r.handle_event(
            &ev(2, "turn_status", json!({"status": "running", "phase": "starting", "session_state": "restarting"})),
            80,
            now,
        );
        assert!(r.phase_label().contains("正在重连"));
        r.handle_event(
            &ev(3, "turn_status", json!({"status": "running", "phase": "starting", "session_state": "ready"})),
            80,
            now,
        );
        assert!(r.phase_label().contains("正在思考"));

        // Push 6 commands (5 done + 1 running) -> bounded to 4 rows with overflow counter + running preserved.
        for i in 1..=5 {
            r.handle_event(
                &ev(10 + i, "tool_event", json!({"id": format!("c{i}"), "tool": "command_execution", "summary": format!("cmd-{i}"), "state": "done"})),
                80,
                now,
            );
        }
        r.handle_event(
            &ev(20, "tool_event", json!({"tool": "Bash", "summary": "running-anon", "state": "running"})),
            80,
            now,
        );
        let live = plain(&r.render_live_lines(80, 7, now)).join("\n");
        assert!(live.contains("+3 条命令"), "expected overflow counter in:\n{live}");
        assert!(live.contains("running-anon"));
        // Without plaintext thinking_delta, stage fallback hint appears during tool phase.
        assert!(live.contains("执行命令中…"));

        // Delta clears commands + records anonymous tombstone so late done does not resurrect.
        r.handle_event(&ev(21, "delta", json!({"text": "done\n"})), 80, now);
        r.handle_event(
            &ev(22, "tool_event", json!({"tool": "Bash", "summary": "running-anon", "state": "done"})),
            80,
            now,
        );
        assert!(!plain(&r.render_live_lines(80, 7, now)).join("\n").contains("running-anon"));

        // ThinkingMode::On commits full dimmed thinking block permanently to scrollback.
        let mut r_on = ActiveTurnRenderer::new(
            Palette::new(true),
            ThinkingMode::On,
            "claude".into(),
            "sonnet".into(),
            true,
            now,
        );
        let u_on = r_on.handle_event(&ev(1, "thinking_delta", json!({"text": "详细分析\n第二行"})), 80, now);
        let on_text = plain(&u_on.committed_lines).join("\n");
        assert!(on_text.contains("thinking>"));
        assert!(on_text.contains("│ 详细分析"));
    }

    #[test]
    fn single_line_delta_without_newline_is_not_duplicated_by_turn_done_reply_md() {
        let now = Instant::now();
        let mut r = ActiveTurnRenderer::new(
            Palette::new(false),
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            true,
            now,
        );

        let u1 = r.handle_event(&ev(1, "delta", json!({"text": "当前分支是 "})), 120, now);
        assert!(u1.committed_lines.is_empty());
        let u2 = r.handle_event(&ev(2, "delta", json!({"text": "`模型选择`。"})), 120, now);
        assert!(u2.committed_lines.is_empty());

        // turn_done carries the full reply_md; must NOT append a second copy!
        let u_done = r.handle_event(
            &ev(
                3,
                "turn_done",
                json!({
                    "status": "succeeded",
                    "reply_md": "当前分支是 `模型选择`。",
                    "provider": "codex",
                    "model": "gpt-6.2-sol",
                    "duration_ms": 1200
                }),
            ),
            120,
            now,
        );
        assert!(u_done.turn_finished);
        let text = plain(&u_done.committed_lines).join("\n");
        assert_eq!(
            text.matches("当前分支是 `模型选择`。").count(),
            1,
            "single-line reply was duplicated:\n{text}"
        );
        assert_eq!(text.matches("assistant>").count(), 1);

        // Contrast: when ZERO deltas arrived, turn_done.reply_md fallback still prints once.
        let mut r_fallback = ActiveTurnRenderer::new(
            Palette::new(false),
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            true,
            now,
        );
        let u_fb = r_fallback.handle_event(
            &ev(
                1,
                "turn_done",
                json!({
                    "status": "succeeded",
                    "reply_md": "无流式单行回复"
                }),
            ),
            120,
            now,
        );
        let fb_text = plain(&u_fb.committed_lines).join("\n");
        assert_eq!(fb_text.matches("无流式单行回复").count(), 1);
        assert!(fb_text.contains("assistant> 无流式单行回复"));
    }
}
