use std::collections::{HashMap, HashSet};
use std::time::Instant;

use herdr_bot_protocol::{
    ApprovalDecision, ApprovalResolutionReason, ChatEventRecord, DeltaPayload,
    ThinkingDeltaPayload, ToolApprovalRequestPayload, ToolApprovalResolvedPayload,
    ToolEventPayload, TurnDonePayload, TurnStatusPayload,
};
use ratatui::text::{Line, Span};

use crate::markdown::StreamingMarkdown;
use crate::text::{
    Palette, display_width, single_line, strip_vt, truncate_display_width, truncate_styled_line,
    wrap_styled_line,
};
use crate::thinking::{
    ThinkingMode, ThinkingPreviewExtractor, semantic_command_hint, semantic_tool_hint,
    stage_fallback_hint,
};

const BRAILLE_FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_VISIBLE_TOOLS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolState {
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone)]
struct EphemeralTool {
    id: Option<String>,
    tool: String,
    is_command: bool,
    summary: String,
    detail: String,
    state: ToolState,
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

    // Ephemeral tool tracker (all tool_event rows live here and are wiped on assistant reply).
    ephemeral_tools: Vec<EphemeralTool>,
    cleared_tool_ids: HashSet<String>,
    cleared_anonymous_counts: HashMap<String, usize>,

    // Active tools for spinner status.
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
            ephemeral_tools: Vec::new(),
            cleared_tool_ids: HashSet::new(),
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
                    // All tool_event items (commands, MCP, file tools, etc.) live strictly in the
                    // ephemeral region and are wiped once the assistant outputs a reply.
                    if self.cancelling || !self.upsert_ephemeral_tool(&tool_ev) {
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

        // Ephemeral tool rows (up to MAX_VISIBLE_TOOLS = 4).
        if !self.ephemeral_tools.is_empty() && remaining > 0 {
            let tool_lines = self.render_tool_lines(safe_w, remaining.min(MAX_VISIBLE_TOOLS));
            remaining = remaining.saturating_sub(tool_lines.len());
            lines.extend(tool_lines);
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
            .ephemeral_tools
            .iter()
            .rfind(|t| t.state == ToolState::Running);
        if let Some(tool) = running {
            if tool.is_command {
                let hint = semantic_command_hint(&tool.summary).or_else(|| {
                    self.ephemeral_tools
                        .iter()
                        .rfind(|t| t.is_command)
                        .and_then(|latest| semantic_command_hint(&latest.summary))
                });
                if let Some(hint) = hint {
                    return Some(hint.to_owned());
                }
            } else if let Some(hint) = semantic_tool_hint(&tool.tool) {
                return Some(hint.to_owned());
            }
        }
        let has_running_command = running.is_some_and(|t| t.is_command);
        let active_tool = running
            .map(|t| t.tool.as_str())
            .or_else(|| self.active_tools.last().map(|(_, n)| n.as_str()));
        stage_fallback_hint(
            &self.phase.phase,
            has_running_command,
            self.had_tool_activity,
            active_tool,
        )
    }

    fn clear_ephemeral_region(&mut self) {
        for tool in self.ephemeral_tools.drain(..) {
            if tool.state == ToolState::Running {
                let key = tool.id.as_ref().unwrap_or(&tool.tool);
                self.active_tools.retain(|(active_key, _)| active_key != key);
            }
            if let Some(id) = tool.id {
                self.cleared_tool_ids.insert(id);
            } else if tool.state == ToolState::Running {
                *self.cleared_anonymous_counts.entry(tool.tool).or_insert(0) += 1;
            }
        }
        self.thinking_preview.reset();
        self.had_tool_activity = false;
    }

    /// Returns whether the event belongs to the current ephemeral region.
    fn upsert_ephemeral_tool(&mut self, ev: &ToolEventPayload) -> bool {
        let id = ev
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let state = match ev.state.as_str() {
            "done" => ToolState::Done,
            "error" => ToolState::Error,
            _ => ToolState::Running,
        };

        let tool = single_line(ev.display_tool_name());
        let is_command = ev.is_ephemeral_command();
        let summary = ev.summary.as_deref().map(single_line).unwrap_or_default();
        let detail = ev.detail.as_deref().map(single_line).unwrap_or_default();

        // Never resurrect a tool whose ephemeral block was already cleared on assistant output.
        if state != ToolState::Running
            && let Some(ref tid) = id
            && self.cleared_tool_ids.contains(tid)
        {
            return false;
        }

        // Update in-place by `id`.
        if let Some(ref tid) = id {
            if let Some(existing) = self
                .ephemeral_tools
                .iter_mut()
                .find(|t| t.id.as_deref() == Some(tid.as_str()))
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
        } else if state != ToolState::Running {
            // Without an ID, match the most recent running tool with the same name.
            if let Some(existing) = self
                .ephemeral_tools
                .iter_mut()
                .rev()
                .find(|t| t.id.is_none() && t.tool == tool && t.state == ToolState::Running)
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
            // If an anonymous running tool was already cleared on reply, suppress its late completion.
            if let Some(count) = self.cleared_anonymous_counts.get_mut(&tool)
                && *count > 0
            {
                *count -= 1;
                return false;
            }
        }

        // If a brand new running tool reuses an old ID, allow it cleanly.
        if let Some(ref tid) = id {
            self.cleared_tool_ids.remove(tid);
        }
        self.ephemeral_tools.push(EphemeralTool {
            id,
            tool,
            is_command,
            summary,
            detail,
            state,
        });
        true
    }

    fn render_tool_lines(&self, safe_w: usize, max_rows: usize) -> Vec<Line<'static>> {
        if max_rows == 0 || self.ephemeral_tools.is_empty() {
            return Vec::new();
        }
        let total = self.ephemeral_tools.len();
        let selected_indices: Vec<usize> = if total <= max_rows {
            (0..total).collect()
        } else {
            // Prioritize all currently running tools + most recent completed tools.
            let mut running: Vec<usize> = self
                .ephemeral_tools
                .iter()
                .enumerate()
                .filter(|(_, t)| t.state == ToolState::Running)
                .map(|(i, _)| i)
                .collect();
            let slots_for_tools = max_rows.saturating_sub(1).max(1);
            if running.len() > slots_for_tools {
                running = running[running.len() - slots_for_tools..].to_vec();
            }
            let mut picked = running;
            let remaining = slots_for_tools.saturating_sub(picked.len());
            if remaining > 0 {
                let mut done_recent: Vec<usize> = self
                    .ephemeral_tools
                    .iter()
                    .enumerate()
                    .filter(|(_, t)| t.state != ToolState::Running)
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
                truncate_display_width(&format!("  … (+{hidden} 个工具)"), safe_w),
                self.palette.dim(),
            )));
        }

        for idx in selected_indices {
            let tool = &self.ephemeral_tools[idx];
            out.push(self.format_ephemeral_tool(tool, safe_w));
        }

        out
    }

    fn format_ephemeral_tool(&self, tool: &EphemeralTool, safe_w: usize) -> Line<'static> {
        let (glyph, glyph_style) = match tool.state {
            ToolState::Running => ("  ▸ ", self.palette.cyan()),
            ToolState::Done => ("  ✓ ", self.palette.green()),
            ToolState::Error => ("  ✗ ", self.palette.red()),
        };
        let label = if tool.tool == "command_execution" {
            "cmd"
        } else {
            tool.tool.as_str()
        };
        let body_text = match tool.state {
            ToolState::Error => {
                if !tool.detail.is_empty() && !tool.summary.is_empty() {
                    format!("{}: {}", tool.summary, tool.detail)
                } else if !tool.detail.is_empty() {
                    tool.detail.clone()
                } else {
                    tool.summary.clone()
                }
            }
            _ => tool.summary.clone(),
        };

        let prefix_w = display_width(glyph) + display_width(label);
        if body_text.is_empty() || safe_w <= prefix_w + 2 {
            let line = Line::from(vec![
                Span::styled(glyph.to_string(), glyph_style),
                Span::styled(label.to_string(), glyph_style),
            ]);
            return truncate_styled_line(&line, safe_w);
        }

        let sep = if tool.state == ToolState::Done {
            " · "
        } else {
            " "
        };
        let avail = safe_w.saturating_sub(prefix_w + display_width(sep));
        let truncated_body = truncate_display_width(&body_text, avail);
        let body_style = if tool.state == ToolState::Error {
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

fn format_remaining_approval(expires_at: u64, now_ms: u64) -> String {
    if expires_at == 0 {
        return String::new();
    }
    let secs = expires_at.saturating_sub(now_ms) / 1000;
    let mins = secs / 60;
    let rem = secs % 60;
    if mins > 0 {
        format!("{mins}m{rem:02}s")
    } else {
        format!("{rem}s")
    }
}

/// Renders the highest-priority inline approval card above the input divider (at most 4 rows).
/// Every returned line is strictly clamped to `<= width - 1` so 1 logical line = 1 physical row.
pub fn render_approval_card(
    req: &ToolApprovalRequestPayload,
    total_pending: usize,
    width: usize,
    max_rows: usize,
    palette: Palette,
    now_ms: u64,
) -> Vec<Line<'static>> {
    if max_rows == 0 {
        return Vec::new();
    }
    let safe_w = width.saturating_sub(1).max(1);
    let mut lines = Vec::new();

    let tool_label = if req.display_name.trim().is_empty() {
        single_line(&req.tool_name)
    } else {
        single_line(&req.display_name)
    };
    let rule_tag = req
        .rule_key
        .as_deref()
        .map(single_line)
        .filter(|s| !s.is_empty())
        .map(|r| format!(" ({r})"))
        .unwrap_or_default();
    let queue_tag = if total_pending > 1 {
        format!(" (1/{total_pending})")
    } else {
        String::new()
    };
    let remaining = format_remaining_approval(req.expires_at, now_ms);
    let ttl_tag = if remaining.is_empty() {
        String::new()
    } else {
        format!(" · 剩余 {remaining}")
    };
    let header_text = format!("[!] 需要审批 · {tool_label}{rule_tag}{queue_tag}{ttl_tag}");
    lines.push(Line::from(Span::styled(
        truncate_display_width(&header_text, safe_w),
        palette.yellow_bold(),
    )));

    let preview_budget = max_rows.saturating_sub(2);
    if preview_budget > 0 {
        let preview_src = if !req.summary.trim().is_empty() {
            req.summary.as_str()
        } else {
            req.description.as_deref().unwrap_or("")
        };
        let clean = single_line(&strip_vt(preview_src));
        if !clean.is_empty() {
            let preview_line = Line::from(vec![
                Span::styled("  ".to_string(), palette.plain()),
                Span::styled(clean, palette.plain()),
            ]);
            let wrapped = wrap_styled_line(&preview_line, safe_w, "  ", palette.plain());
            for row in wrapped.into_iter().take(preview_budget.min(2)) {
                lines.push(truncate_styled_line(&row, safe_w));
            }
        }
    }

    if lines.len() < max_rows {
        let hint = if req.allow_session_supported {
            "  [y] 允许一次  [a] 本会话放行  [n] 拒绝  [Esc] 取消"
        } else {
            "  [y] 允许一次  [n] 拒绝  [Esc] 取消"
        };
        lines.push(Line::from(Span::styled(
            truncate_display_width(hint, safe_w),
            palette.dim(),
        )));
    }

    lines
}

pub fn format_approval_resolved_line(
    ev: &ToolApprovalResolvedPayload,
    palette: Palette,
) -> Line<'static> {
    let tool = single_line(&ev.tool_name);
    let summary = single_line(&strip_vt(&ev.summary));
    let tail = if summary.is_empty() {
        String::new()
    } else {
        format!(": {}", truncate_display_width(&summary, 120))
    };
    match ev.decision {
        ApprovalDecision::AllowOnce => {
            let label = if ev.reason == ApprovalResolutionReason::SafeReadonly {
                "✓ 已自动放行（安全只读）"
            } else {
                "✓ 已允许一次"
            };
            Line::from(Span::styled(
                format!("{label} · {tool}{tail}"),
                palette.green(),
            ))
        }
        ApprovalDecision::AllowSession => {
            let scope = ev
                .rule_key
                .as_deref()
                .map(single_line)
                .filter(|s| !s.is_empty())
                .unwrap_or(tool);
            let label = if ev.reason == ApprovalResolutionReason::SessionRule {
                "✓ 已自动放行（本会话规则）"
            } else {
                "✓ 已本会话放行"
            };
            Line::from(Span::styled(
                format!("{label} · {scope}{tail}"),
                palette.green(),
            ))
        }
        ApprovalDecision::Deny => {
            let reason = match ev.reason {
                ApprovalResolutionReason::Timeout => "超时",
                ApprovalResolutionReason::Cancelled => "已取消",
                ApprovalResolutionReason::ProcessExit => "进程退出",
                ApprovalResolutionReason::ModeDowngrade => "权限已降级",
                ApprovalResolutionReason::User
                | ApprovalResolutionReason::SessionRule
                | ApprovalResolutionReason::SafeReadonly => "用户拒绝",
            };
            Line::from(Span::styled(
                format!("✗ 已拒绝（{reason}） · {tool}{tail}"),
                palette.yellow(),
            ))
        }
    }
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
    fn all_tools_including_mcp_and_file_tools_stay_ephemeral_and_clear_on_reply() {
        let now = Instant::now();
        let mut r = ActiveTurnRenderer::new(
            Palette::new(false),
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            true,
            now,
        );

        let u1 = r.handle_event(
            &ev(1, "tool_event", json!({"id": "m1", "tool": "list_mcp_resources", "state": "running"})),
            80,
            now,
        );
        assert!(u1.committed_lines.is_empty(), "MCP tool must not commit to scrollback");
        let live1 = plain(&r.render_live_lines(80, 8, now)).join("\n");
        assert!(live1.contains("▸ list_mcp_resources"));
        assert!(live1.contains("正在查询 MCP 资源"));

        let u2 = r.handle_event(
            &ev(2, "tool_event", json!({"id": "m1", "tool": "list_mcp_resources", "state": "done"})),
            80,
            now,
        );
        assert!(u2.committed_lines.is_empty());

        let u3 = r.handle_event(
            &ev(3, "tool_event", json!({"id": "m2", "tool": "list_mcp_resource_templates", "state": "running"})),
            80,
            now,
        );
        assert!(u3.committed_lines.is_empty());
        assert_eq!(r.stage_hint().as_deref(), Some("正在查询 MCP 资源"));

        let u4 = r.handle_event(
            &ev(4, "tool_event", json!({"id": "r1", "tool": "read_file", "summary": "README.md", "state": "running"})),
            80,
            now,
        );
        assert!(u4.committed_lines.is_empty(), "read_file must not commit to scrollback");
        let live2 = plain(&r.render_live_lines(80, 8, now)).join("\n");
        assert!(live2.contains("✓ list_mcp_resources"));
        assert!(live2.contains("▸ list_mcp_resource_templates"));
        assert!(live2.contains("▸ read_file README.md"));
        assert!(live2.contains("正在阅读源码"));

        // Assistant delta wipes every ephemeral tool and sets tombstones.
        let u_delta = r.handle_event(&ev(5, "delta", json!({"text": "处理完成。\n"})), 80, now);
        let committed = plain(&u_delta.committed_lines).join("\n");
        assert!(committed.contains("assistant> 处理完成。"));
        for tool in ["list_mcp_resources", "list_mcp_resource_templates", "read_file", "README.md"] {
            assert!(!committed.contains(tool), "{tool} leaked into scrollback:\n{committed}");
        }

        // Late completion for cleared MCP/file tools must NOT resurrect them.
        r.handle_event(
            &ev(6, "tool_event", json!({"id": "m2", "tool": "list_mcp_resource_templates", "state": "done"})),
            80,
            now,
        );
        r.handle_event(
            &ev(7, "tool_event", json!({"id": "r1", "tool": "read_file", "summary": "README.md", "state": "done"})),
            80,
            now,
        );
        let live_after = plain(&r.render_live_lines(80, 8, now)).join("\n");
        for tool in ["list_mcp_resources", "list_mcp_resource_templates", "read_file", "README.md"] {
            assert!(!live_after.contains(tool), "{tool} resurrected in live region:\n{live_after}");
        }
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
        assert!(live.contains("+3 个工具"), "expected overflow counter in:\n{live}");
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
