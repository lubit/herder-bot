use std::io::{self, Write};

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::Line;
use ratatui::widgets::Widget;

use crate::text::{line_display_width, truncate_styled_line};

const SYNC_BEGIN: &[u8] = b"\x1b[?2026h";
const SYNC_END: &[u8] = b"\x1b[?2026l";

/// Dynamic-height Inline Viewport + `insert_before` native scrollback engine.
///
/// Unlike vanilla `ratatui::Viewport::Inline(fixed_height)` which leaves blank ghost rows
/// when the ephemeral region shrinks, `InlineTerminal` dynamically expands and shrinks
/// its bottom viewport inside DEC 2026 synchronized frames:
/// - `commit_and_draw()` erases the viewport, appends permanent styled lines to native
///   terminal scrollback (preserving mouse selection, copy-paste, scroll wheel, and `hc read`),
///   and immediately redraws the updated/shrunk bottom viewport below.
/// - Every inline row is rendered through a `ratatui::Buffer` clamped to `width - 1` so
///   1 logical row == 1 physical row (never triggers terminal `xenl` pending wrap).
pub struct InlineTerminal<W: Write> {
    writer: W,
    width: u16,
    height: u16,
    color: bool,
    viewport_height: u16,
    cursor_row_offset: u16,
    cursor_col: u16,
    prev_line_widths: Vec<u16>,
}

impl<W: Write> InlineTerminal<W> {
    pub fn new(writer: W, width: u16, height: u16, color: bool) -> Self {
        Self {
            writer,
            width: width.max(2),
            height: height.max(2),
            color,
            viewport_height: 0,
            cursor_row_offset: 0,
            cursor_col: 0,
            prev_line_widths: Vec::new(),
        }
    }

    pub fn size(&self) -> (u16, u16) {
        (self.width, self.height)
    }

    #[cfg(test)]
    pub fn viewport_height(&self) -> u16 {
        self.viewport_height
    }

    #[cfg(test)]
    pub fn writer_mut(&mut self) -> &mut W {
        &mut self.writer
    }

    pub fn write_raw(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.writer.write_all(bytes)?;
        self.writer.flush()
    }

    /// Updates dimensions after terminal resize, compensating for line reflow if width shrank.
    pub fn resize(
        &mut self,
        new_width: u16,
        new_height: u16,
        viewport_lines: &[Line<'static>],
        cursor: Option<(u16, u16)>,
    ) -> io::Result<()> {
        let next_w = new_width.max(2);
        let next_h = new_height.max(2);

        let mut buf = Vec::with_capacity(512);
        buf.extend_from_slice(SYNC_BEGIN);
        self.clear_viewport_for_resize(next_w, next_h, &mut buf);
        self.write_viewport_into(&mut buf, viewport_lines, cursor);
        buf.extend_from_slice(SYNC_END);
        self.writer.write_all(&buf)?;
        self.writer.flush()
    }

    /// Atomically compensates for a terminal resize, commits permanent lines into scrollback,
    /// and redraws the bottom viewport at the new dimensions in a single synchronized frame.
    pub fn resize_and_commit_and_draw(
        &mut self,
        new_width: u16,
        new_height: u16,
        committed: &[Line<'static>],
        viewport_lines: &[Line<'static>],
        cursor: Option<(u16, u16)>,
    ) -> io::Result<()> {
        if committed.is_empty() {
            return self.resize(new_width, new_height, viewport_lines, cursor);
        }

        let next_w = new_width.max(2);
        let next_h = new_height.max(2);

        let mut buf = Vec::with_capacity(1024);
        buf.extend_from_slice(SYNC_BEGIN);
        self.clear_viewport_for_resize(next_w, next_h, &mut buf);
        write_committed_lines(&mut buf, committed, self.color);
        self.write_viewport_into(&mut buf, viewport_lines, cursor);
        buf.extend_from_slice(SYNC_END);
        self.writer.write_all(&buf)?;
        self.writer.flush()
    }

    /// Atomically commits permanent lines into native scrollback above the viewport AND
    /// redraws the dynamic-height bottom viewport in one synchronized terminal write.
    pub fn commit_and_draw(
        &mut self,
        committed: &[Line<'static>],
        viewport_lines: &[Line<'static>],
        cursor: Option<(u16, u16)>,
    ) -> io::Result<()> {
        if committed.is_empty() {
            return self.draw(viewport_lines, cursor);
        }

        let mut buf = Vec::with_capacity(1024);
        buf.extend_from_slice(SYNC_BEGIN);

        self.move_to_viewport_top(&mut buf);
        if self.viewport_height > 0 {
            buf.extend_from_slice(b"\x1b[0J");
            self.viewport_height = 0;
            self.cursor_row_offset = 0;
            self.cursor_col = 0;
            self.prev_line_widths.clear();
        }

        write_committed_lines(&mut buf, committed, self.color);

        self.write_viewport_into(&mut buf, viewport_lines, cursor);
        buf.extend_from_slice(SYNC_END);
        self.writer.write_all(&buf)?;
        self.writer.flush()
    }

    /// Redraws the bottom dynamic-height viewport in-place (expanding or shrinking seamlessly).
    pub fn draw(
        &mut self,
        viewport_lines: &[Line<'static>],
        cursor: Option<(u16, u16)>,
    ) -> io::Result<()> {
        let mut buf = Vec::with_capacity(512);
        buf.extend_from_slice(SYNC_BEGIN);
        self.move_to_viewport_top(&mut buf);
        self.write_viewport_into(&mut buf, viewport_lines, cursor);
        buf.extend_from_slice(SYNC_END);
        self.writer.write_all(&buf)?;
        self.writer.flush()
    }

    /// Erases the entire bottom viewport cleanly (called on exit).
    pub fn clear(&mut self) -> io::Result<()> {
        if self.viewport_height == 0 {
            return Ok(());
        }
        let mut buf = Vec::with_capacity(64);
        buf.extend_from_slice(SYNC_BEGIN);
        self.move_to_viewport_top(&mut buf);
        buf.extend_from_slice(b"\x1b[0J");
        buf.extend_from_slice(SYNC_END);
        self.viewport_height = 0;
        self.cursor_row_offset = 0;
        self.cursor_col = 0;
        self.prev_line_widths.clear();
        self.writer.write_all(&buf)?;
        self.writer.flush()
    }

    /// Clears the visible terminal screen, moves the cursor to home (1, 1), and resets
    /// inline viewport tracking so the next draw starts cleanly from the top.
    pub fn clear_screen(&mut self) -> io::Result<()> {
        let mut buf = Vec::with_capacity(64);
        buf.extend_from_slice(SYNC_BEGIN);
        buf.extend_from_slice(b"\x1b[2J\x1b[H");
        buf.extend_from_slice(SYNC_END);
        self.viewport_height = 0;
        self.cursor_row_offset = 0;
        self.cursor_col = 0;
        self.prev_line_widths.clear();
        self.writer.write_all(&buf)?;
        self.writer.flush()
    }

    fn clear_viewport_for_resize(&mut self, next_w: u16, next_h: u16, buf: &mut Vec<u8>) {
        let old_w = self.width;
        if self.viewport_height > 0 {
            let rows_above_cursor = if next_w < old_w && !self.prev_line_widths.is_empty() {
                let mut sum = 0u16;
                for &lw in self
                    .prev_line_widths
                    .iter()
                    .take(usize::from(self.cursor_row_offset))
                {
                    let wrapped = if lw == 0 {
                        1
                    } else {
                        lw.div_ceil(next_w).max(1)
                    };
                    sum = sum.saturating_add(wrapped);
                }
                let cursor_extra = self.cursor_col / next_w;
                sum.saturating_add(cursor_extra)
                    .min(next_h.saturating_sub(1))
            } else {
                self.cursor_row_offset.min(next_h.saturating_sub(1))
            };
            buf.push(b'\r');
            if rows_above_cursor > 0 {
                let _ = write!(buf, "\x1b[{rows_above_cursor}A");
            }
            buf.extend_from_slice(b"\x1b[0J");
            self.viewport_height = 0;
            self.cursor_row_offset = 0;
            self.cursor_col = 0;
            self.prev_line_widths.clear();
        }
        self.width = next_w;
        self.height = next_h;
    }

    fn move_to_viewport_top(&self, buf: &mut Vec<u8>) {
        if self.viewport_height == 0 {
            return;
        }
        buf.push(b'\r');
        if self.cursor_row_offset > 0 {
            let _ = write!(buf, "\x1b[{}A", self.cursor_row_offset);
        }
    }

    fn write_viewport_into(
        &mut self,
        buf: &mut Vec<u8>,
        viewport_lines: &[Line<'static>],
        cursor: Option<(u16, u16)>,
    ) {
        let max_rows = usize::from(self.height.saturating_sub(1).max(1));
        let dropped = viewport_lines.len().saturating_sub(max_rows);
        let visible_slice = &viewport_lines[dropped..];

        let new_h = u16::try_from(visible_slice.len()).unwrap_or(u16::MAX);
        let old_h = self.viewport_height;

        if new_h == 0 {
            if old_h > 0 {
                buf.extend_from_slice(b"\x1b[0J");
            }
            self.viewport_height = 0;
            self.cursor_row_offset = 0;
            self.cursor_col = 0;
            self.prev_line_widths.clear();
            return;
        }

        // Render via ratatui Buffer strictly clamped to width - 1 (prevents xenl deferred wrap).
        let safe_w = self.width.saturating_sub(1).max(1);
        let area = Rect::new(0, 0, safe_w, new_h);
        let mut cell_buf = Buffer::empty(area);
        let mut widths = Vec::with_capacity(usize::from(new_h));

        for (row_idx, raw_line) in visible_slice.iter().enumerate() {
            let clamped = truncate_styled_line(raw_line, usize::from(safe_w));
            widths.push(u16::try_from(line_display_width(&clamped)).unwrap_or(safe_w));
            let row_rect = Rect::new(0, row_idx as u16, safe_w, 1);
            clamped.render(row_rect, &mut cell_buf);
        }

        for y in 0..new_h {
            buf.push(b'\r');
            render_buffer_row_ansi(buf, &cell_buf, y, self.color);
            buf.extend_from_slice(b"\x1b[0K");
            if y + 1 < new_h {
                buf.extend_from_slice(b"\r\n");
            }
        }

        // If viewport shrank, erase every leftover row below line `new_h - 1` -> ZERO ghost lines!
        if new_h < old_h {
            buf.extend_from_slice(b"\x1b[0J");
        }

        // Position physical cursor cleanly inside the viewport.
        let last_row = new_h - 1;
        if let Some((cx, cy)) = cursor {
            let shifted_y = cy.saturating_sub(u16::try_from(dropped).unwrap_or(u16::MAX));
            let target_y = shifted_y.min(last_row);
            let target_x = cx.min(safe_w);
            if target_y < last_row {
                let up = last_row - target_y;
                let _ = write!(buf, "\x1b[{up}A");
            }
            let _ = write!(buf, "\x1b[{}G", target_x + 1);
            self.cursor_row_offset = target_y;
            self.cursor_col = target_x;
        } else {
            self.cursor_row_offset = last_row;
            self.cursor_col = widths.last().copied().unwrap_or(0);
        }

        self.viewport_height = new_h;
        self.prev_line_widths = widths;
    }

    #[cfg(test)]
    pub fn into_inner(self) -> W {
        self.writer
    }
}

fn write_committed_lines(buf: &mut Vec<u8>, committed: &[Line<'static>], color: bool) {
    for line in committed {
        buf.extend_from_slice(b"\r\x1b[0K");
        render_line_ansi(buf, line, color);
        buf.extend_from_slice(b"\r\n");
    }
}

fn render_line_ansi(buf: &mut Vec<u8>, line: &Line<'_>, color: bool) {
    let mut active_style = Style::default();
    for span in &line.spans {
        if span.content.is_empty() {
            continue;
        }
        if color && span.style != active_style {
            write_sgr_transition(buf, span.style);
            active_style = span.style;
        }
        buf.extend_from_slice(span.content.as_bytes());
    }
    if color && active_style != Style::default() {
        buf.extend_from_slice(b"\x1b[0m");
    }
}

fn render_buffer_row_ansi(buf: &mut Vec<u8>, cell_buf: &Buffer, y: u16, color: bool) {
    let width = cell_buf.area.width;
    // Find last non-default cell so we don't emit trailing spaces.
    let mut last_non_empty: Option<u16> = None;
    for x in (0..width).rev() {
        let cell = &cell_buf[(x, y)];
        if cell.symbol() != " " || cell.style() != Style::default() {
            last_non_empty = Some(x);
            break;
        }
    }
    let Some(end_x) = last_non_empty else {
        return;
    };

    let mut active_style = Style::default();
    let mut x = 0u16;
    while x <= end_x {
        let cell = &cell_buf[(x, y)];
        let sym = cell.symbol();
        let style = cell.style();
        if !sym.is_empty() {
            if color && style != active_style {
                write_sgr_transition(buf, style);
                active_style = style;
            }
            buf.extend_from_slice(sym.as_bytes());
        }
        // Advance by display width so trailing continuation cells of wide CJK chars are skipped.
        let step = u16::try_from(unicode_width::UnicodeWidthStr::width(sym)).unwrap_or(1);
        x += step.max(1);
    }
    if color && active_style != Style::default() {
        buf.extend_from_slice(b"\x1b[0m");
    }
}

fn write_sgr_transition(buf: &mut Vec<u8>, style: Style) {
    buf.extend_from_slice(b"\x1b[0");
    if style.add_modifier.contains(Modifier::BOLD) {
        buf.extend_from_slice(b";1");
    }
    if style.add_modifier.contains(Modifier::DIM) {
        buf.extend_from_slice(b";2");
    }
    if style.add_modifier.contains(Modifier::ITALIC) {
        buf.extend_from_slice(b";3");
    }
    if style.add_modifier.contains(Modifier::UNDERLINED) {
        buf.extend_from_slice(b";4");
    }
    if style.add_modifier.contains(Modifier::CROSSED_OUT) {
        buf.extend_from_slice(b";9");
    }
    if let Some(fg) = style.fg
        && let Some(code) = ansi16_fg(fg)
    {
        let _ = write!(buf, ";{code}");
    }
    buf.push(b'm');
}

fn ansi16_fg(color: Color) -> Option<u8> {
    match color {
        Color::Black => Some(30),
        Color::Red => Some(31),
        Color::Green => Some(32),
        Color::Yellow => Some(33),
        Color::Blue => Some(34),
        Color::Magenta => Some(35),
        Color::Cyan => Some(36),
        Color::Gray => Some(37),
        Color::DarkGray => Some(90),
        Color::LightRed => Some(91),
        Color::LightGreen => Some(92),
        Color::LightYellow => Some(93),
        Color::LightBlue => Some(94),
        Color::LightMagenta => Some(95),
        Color::LightCyan => Some(96),
        Color::White => Some(97),
        _ => None,
    }
}

/// Lightweight virtual VT terminal emulator (test-only) that executes actual emitted ANSI escape
/// sequences (`\r`, `\n`, `\x1b[NA`, `\x1b[NG`, `\x1b[0K`, `\x1b[0J`, DEC 2026, SGR),
/// including VT100 auto-wrap and shrink reflow, to prove zero ghost lines or stranded spinners.
#[cfg(test)]
pub(crate) struct VirtualTerminal {
    width: usize,
    height: usize,
    scrollback: Vec<String>,
    screen: Vec<Vec<char>>,
    cx: usize,
    cy: usize,
}

#[cfg(test)]
impl VirtualTerminal {
    pub(crate) fn new(width: usize, height: usize) -> Self {
        Self {
            width,
            height,
            scrollback: Vec::new(),
            screen: vec![vec![' '; width]; height],
            cx: 0,
            cy: 0,
        }
    }

    fn newline(&mut self) {
        if self.cy + 1 < self.height {
            self.cy += 1;
        } else {
            let top: String = self.screen.remove(0).into_iter().filter(|&c| c != '\0').collect();
            self.scrollback.push(top.trim_end().to_string());
            self.screen.push(vec![' '; self.width]);
        }
    }

    pub(crate) fn resize_reflow(&mut self, new_width: usize, new_height: usize) {
        let new_width = new_width.max(2);
        let new_height = new_height.max(2);

        let last_non_empty = self
            .screen
            .iter()
            .rposition(|row| row.iter().any(|&c| c != ' ' && c != '\0'))
            .unwrap_or(0);
        let last_active = self.cy.max(last_non_empty);

        let mut reflowed: Vec<Vec<char>> = Vec::new();
        let mut next_cx = 0usize;
        let mut next_cy = 0usize;

        for r in 0..=last_active {
            let row = &self.screen[r];
            let content_len = row
                .iter()
                .rposition(|&c| c != ' ' && c != '\0')
                .map(|idx| idx + 1)
                .unwrap_or(0);
            let effective_len = if r == self.cy {
                content_len.max(self.cx)
            } else {
                content_len
            };
            let base_y = reflowed.len();
            let chunk_count = if effective_len == 0 {
                1
            } else {
                effective_len.div_ceil(new_width)
            };
            for c_idx in 0..chunk_count {
                let mut new_row = vec![' '; new_width];
                let start = c_idx * new_width;
                let end = ((c_idx + 1) * new_width).min(content_len);
                if start < end {
                    new_row[..(end - start)].copy_from_slice(&row[start..end]);
                }
                reflowed.push(new_row);
            }
            if r == self.cy {
                next_cy = base_y + (self.cx / new_width);
                next_cx = self.cx % new_width;
                if next_cy >= reflowed.len() {
                    reflowed.push(vec![' '; new_width]);
                }
            }
        }

        while reflowed.len() > new_height {
            let top: String = reflowed.remove(0).into_iter().filter(|&c| c != '\0').collect();
            self.scrollback.push(top.trim_end().to_string());
            next_cy = next_cy.saturating_sub(1);
        }
        while reflowed.len() < new_height {
            reflowed.push(vec![' '; new_width]);
        }

        self.width = new_width;
        self.height = new_height;
        self.screen = reflowed;
        self.cx = next_cx.min(new_width.saturating_sub(1));
        self.cy = next_cy.min(new_height.saturating_sub(1));
    }

    pub(crate) fn feed(&mut self, data: &[u8]) {
        let text = String::from_utf8_lossy(data);
        let bytes = text.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
                i += 2;
                let start = i;
                while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
                if i >= bytes.len() {
                    break;
                }
                let params = &text[start..i];
                let cmd = bytes[i] as char;
                i += 1;
                self.exec_csi(params, cmd);
                continue;
            }
            let ch = text[i..].chars().next().unwrap();
            i += ch.len_utf8();
            match ch {
                '\r' => self.cx = 0,
                '\n' => self.newline(),
                c if c.is_control() => {}
                c => {
                    let w = unicode_width::UnicodeWidthChar::width(c).unwrap_or(1).max(1);
                    if self.cx + w > self.width {
                        self.newline();
                        self.cx = 0;
                    }
                    if self.cx < self.width {
                        self.screen[self.cy][self.cx] = c;
                        for k in 1..w {
                            if self.cx + k < self.width {
                                self.screen[self.cy][self.cx + k] = '\0';
                            }
                        }
                        self.cx = (self.cx + w).min(self.width);
                    }
                }
            }
        }
    }

    fn exec_csi(&mut self, params: &str, cmd: char) {
        if params.starts_with('?') {
            return; // DEC private mode (e.g., ?2026h / ?2026l)
        }
        let n = params.parse::<usize>().unwrap_or(0);
        match cmd {
            'A' => {
                self.cy = self.cy.saturating_sub(n.max(1));
            }
            'G' => {
                self.cx = n.saturating_sub(1).min(self.width.saturating_sub(1));
            }
            'K' => {
                if n == 0 {
                    for x in self.cx..self.width {
                        self.screen[self.cy][x] = ' ';
                    }
                } else if n == 2 {
                    for x in 0..self.width {
                        self.screen[self.cy][x] = ' ';
                    }
                }
            }
            'J' => {
                if n == 0 {
                    for x in self.cx..self.width {
                        self.screen[self.cy][x] = ' ';
                    }
                    for y in (self.cy + 1)..self.height {
                        for x in 0..self.width {
                            self.screen[y][x] = ' ';
                        }
                    }
                } else if n == 2 {
                    for y in 0..self.height {
                        for x in 0..self.width {
                            self.screen[y][x] = ' ';
                        }
                    }
                }
            }
            'H' => {
                if params.is_empty() {
                    self.cx = 0;
                    self.cy = 0;
                } else {
                    let mut parts = params.split(';');
                    let row = parts
                        .next()
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(1)
                        .saturating_sub(1);
                    let col = parts
                        .next()
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(1)
                        .saturating_sub(1);
                    self.cy = row.min(self.height.saturating_sub(1));
                    self.cx = col.min(self.width.saturating_sub(1));
                }
            }
            'm' => {}
            _ => {}
        }
    }

    pub(crate) fn cursor_pos(&self) -> (usize, usize) {
        (self.cx, self.cy)
    }

    pub(crate) fn screen_text(&self) -> String {
        let mut out = Vec::new();
        for row in &self.screen {
            let line: String = row.iter().copied().filter(|&c| c != '\0').collect();
            let trimmed = line.trim_end();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
        out.join("\n")
    }

    pub(crate) fn all_visible_text(&self) -> String {
        let mut out = self.scrollback.clone();
        for row in &self.screen {
            let line: String = row.iter().copied().filter(|&c| c != '\0').collect();
            let trimmed = line.trim_end();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
        out.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use herdr_bot_protocol::ChatEventRecord;
    use serde_json::json;

    use super::*;
    use crate::live_region::ActiveTurnRenderer;
    use crate::text::Palette;
    use crate::thinking::ThinkingMode;

    #[test]
    fn virtual_terminal_proves_commands_and_thinking_vanish_completely_on_assistant_reply() {
        let now = Instant::now();
        let palette = Palette::new(true);
        let mut term = InlineTerminal::new(Vec::<u8>::new(), 80, 20, true);
        let mut turn = ActiveTurnRenderer::new(
            palette,
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            true,
            now,
        );

        let dock = vec![Line::from("you> ")];

        // 1. Thinking + command_execution + MCP + file tools render in bottom dynamic viewport.
        let mk = |seq, kind: &str, payload| ChatEventRecord {
            seq,
            chat_id: "default".into(),
            turn_id: Some("t1".into()),
            kind: kind.into(),
            payload,
            created_at: None,
        };
        turn.handle_event(&mk(1, "thinking_delta", json!({"text": "**Scanning files**\nChecking src/chat"})), 80, now);
        turn.handle_event(&mk(2, "tool_event", json!({"id": "c1", "tool": "command_execution", "summary": "rg -n live src/", "state": "running"})), 80, now);
        turn.handle_event(&mk(3, "tool_event", json!({"id": "m1", "tool": "list_mcp_resources", "state": "done"})), 80, now);
        turn.handle_event(&mk(4, "tool_event", json!({"id": "m2", "tool": "list_mcp_resource_templates", "state": "done"})), 80, now);
        turn.handle_event(&mk(5, "tool_event", json!({"id": "r1", "tool": "read_file", "summary": "README.md", "state": "done"})), 80, now);

        let mut vp = turn.render_live_lines(80, 10, now);
        vp.extend(dock.clone());
        term.draw(&vp, Some((5, (vp.len() - 1) as u16))).unwrap();
        let h_during = term.viewport_height();
        assert!(h_during >= 6, "viewport should expand to hold tools + thinking + spinner + dock");

        // Snapshot mid-turn virtual screen: all tools & thinking ARE visible right now!
        let mut vt_mid = VirtualTerminal::new(80, 20);
        vt_mid.feed(term.writer.as_slice());
        let mid_text = vt_mid.all_visible_text();
        assert!(mid_text.contains("rg -n live src/"));
        assert!(mid_text.contains("list_mcp_resources"));
        assert!(mid_text.contains("list_mcp_resource_templates"));
        assert!(mid_text.contains("read_file"));
        assert!(mid_text.contains("Scanning files"));
        assert!(mid_text.contains("you>"));

        // 2. Assistant emits delta + turn_done -> viewport shrinks back to 1 row (`you> `),
        //    and NEITHER scrollback NOR screen retains any tool_event or thinking!
        let u_delta = turn.handle_event(&mk(6, "delta", json!({"text": "所有检查完成，一切正常。\n"})), 80, now);
        let mut vp2 = turn.render_live_lines(80, 10, now);
        vp2.extend(dock.clone());
        term.commit_and_draw(&u_delta.committed_lines, &vp2, Some((5, (vp2.len() - 1) as u16))).unwrap();

        let u_done = turn.handle_event(
            &mk(7, "turn_done", json!({"status": "succeeded", "provider": "codex", "model": "gpt-6.2-sol", "duration_ms": 900})),
            80,
            now,
        );
        term.commit_and_draw(&u_done.committed_lines, &dock, Some((5, 0))).unwrap();
        assert_eq!(term.viewport_height(), 1, "viewport must shrink back with zero ghost blank rows");

        let bytes = term.into_inner();
        let mut vt_final = VirtualTerminal::new(80, 20);
        vt_final.feed(&bytes);
        let final_text = vt_final.all_visible_text();
        assert!(final_text.contains("assistant> 所有检查完成，一切正常。"));
        assert!(final_text.contains("[codex · gpt-6.2-sol · 0.9s]"));
        assert!(final_text.contains("you>"));
        for leaked in [
            "rg -n live src/",
            "list_mcp_resources",
            "list_mcp_resource_templates",
            "read_file",
            "README.md",
            "Scanning files",
        ] {
            assert!(!final_text.contains(leaked), "{leaked} leaked into final screen:\n{final_text}");
        }
    }

    #[test]
    fn virtual_terminal_handles_segmented_reply_multiline_cmd_cancel_and_resize() {
        let now = Instant::now();
        let palette = Palette::new(true);
        let mut term = InlineTerminal::new(Vec::<u8>::new(), 80, 20, true);
        let mut turn = ActiveTurnRenderer::new(
            palette,
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            true,
            now,
        );
        let dock = vec![Line::from("you> ")];
        let mk = |seq, kind: &str, payload| ChatEventRecord {
            seq,
            chat_id: "default".into(),
            turn_id: Some("t2".into()),
            kind: kind.into(),
            payload,
            created_at: None,
        };

        // Segment 1 text -> multiline command_execution -> resize narrower -> segment 2 text -> done.
        let u1 = turn.handle_event(&mk(1, "delta", json!({"text": "第一段结论\n"})), 80, now);
        let mut vp = turn.render_live_lines(80, 8, now);
        vp.extend(dock.clone());
        term.commit_and_draw(&u1.committed_lines, &vp, Some((5, (vp.len() - 1) as u16))).unwrap();

        turn.handle_event(
            &mk(2, "tool_event", json!({"id": "m1", "tool": "command_execution", "summary": "python3 -c '\nprint(1)\nprint(2)\n'", "state": "running"})),
            80,
            now,
        );
        let mut vp_cmd = turn.render_live_lines(80, 8, now);
        vp_cmd.extend(dock.clone());
        term.draw(&vp_cmd, Some((5, (vp_cmd.len() - 1) as u16))).unwrap();

        // Narrow resize while live region is active must not corrupt lines.
        let mut vp_narrow = turn.render_live_lines(40, 8, now);
        vp_narrow.extend(dock.clone());
        term.resize(40, 14, &vp_narrow, Some((5, (vp_narrow.len() - 1) as u16))).unwrap();

        let u2 = turn.handle_event(&mk(3, "delta", json!({"text": "第二段结论\n"})), 40, now);
        let mut vp2 = turn.render_live_lines(40, 8, now);
        vp2.extend(dock.clone());
        term.commit_and_draw(&u2.committed_lines, &vp2, Some((5, (vp2.len() - 1) as u16))).unwrap();

        let u3 = turn.handle_event(&mk(4, "turn_done", json!({"status": "succeeded"})), 40, now);
        term.commit_and_draw(&u3.committed_lines, &dock, Some((5, 0))).unwrap();
        assert_eq!(term.viewport_height(), 1);

        let bytes = term.into_inner();
        let mut vt = VirtualTerminal::new(80, 20);
        vt.feed(&bytes);
        let final_text = vt.all_visible_text();
        assert_eq!(final_text.matches("assistant>").count(), 1);
        assert!(final_text.contains("第一段结论"));
        assert!(final_text.contains("第二段结论"));
        assert!(!final_text.contains("python3 -c"), "multiline command leaked:\n{final_text}");

        // Cancelled turn also erases ephemeral commands cleanly before [interrupted].
        let mut term2 = InlineTerminal::new(Vec::<u8>::new(), 60, 16, true);
        let mut turn2 = ActiveTurnRenderer::new(
            palette,
            ThinkingMode::Summary,
            "codex".into(),
            "gpt-6.2-sol".into(),
            true,
            now,
        );
        turn2.handle_event(
            &mk(1, "tool_event", json!({"id": "x1", "tool": "command_execution", "summary": "sleep 99", "state": "running"})),
            60,
            now,
        );
        let mut vp_c = turn2.render_live_lines(60, 8, now);
        vp_c.extend(dock.clone());
        term2.draw(&vp_c, Some((5, (vp_c.len() - 1) as u16))).unwrap();
        let cancel_lines = turn2.mark_cancelling(60);
        term2.commit_and_draw(&cancel_lines, &dock, Some((5, 0))).unwrap();
        let done_c = turn2.handle_event(&mk(2, "turn_done", json!({"status": "interrupted"})), 60, now);
        term2.commit_and_draw(&done_c.committed_lines, &dock, Some((5, 0))).unwrap();

        let mut vt2 = VirtualTerminal::new(60, 16);
        vt2.feed(&term2.into_inner());
        let cancel_text = vt2.all_visible_text();
        assert!(cancel_text.contains("正在取消当前回复…"));
        assert!(cancel_text.contains("[interrupted]"));
        assert!(!cancel_text.contains("sleep 99"), "cancelled command leaked:\n{cancel_text}");
    }

    #[test]
    fn commit_and_draw_clears_dirty_row_with_cr_el0_before_each_line() {
        let mut vt = VirtualTerminal::new(80, 12);
        // Simulate stray leftover spinner text already sitting on the current terminal row.
        vt.feed("⠧ 正在连接 codex… 7.7s".as_bytes());

        let mut term = InlineTerminal::new(Vec::<u8>::new(), 80, 12, false);
        let committed = vec![Line::from("assistant> ok")];
        let dock = vec![Line::from("you> ")];
        term.commit_and_draw(&committed, &dock, Some((5, 0))).unwrap();

        let bytes = term.into_inner();
        let raw = String::from_utf8_lossy(&bytes);
        assert!(
            raw.contains("\r\x1b[0Kassistant> ok\r\n"),
            "expected \\r\\x1b[0K prefix before committed line, got: {raw:?}"
        );

        vt.feed(&bytes);
        let text = vt.all_visible_text();
        assert!(text.contains("assistant> ok"), "missing reply:\n{text}");
        assert!(
            !text.contains("正在连接"),
            "leftover text on row survived commit_and_draw:\n{text}"
        );
    }

    #[test]
    fn resize_shrink_with_reflow_erases_old_spinner_and_divider_cleanly() {
        let mut vt = VirtualTerminal::new(200, 20);
        let mut term = InlineTerminal::new(Vec::<u8>::new(), 200, 20, false);

        // Initial frame at cols=200 with a 199-col divider line.
        let vp_200 = vec![
            Line::from("⠧ 正在连接 codex… 7.7s"),
            Line::from("─".repeat(199)),
            Line::from("you> "),
        ];
        term.draw(&vp_200, Some((5, 2))).unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));

        // PTY shrinks from 200 -> 161: the 199-col divider reflows onto 2 physical rows.
        vt.resize_reflow(161, 20);

        // Commit assistant reply + shrink viewport atomically at new width 161.
        let committed = vec![Line::from("assistant> 当前分支是 模型选择。")];
        let vp_161 = vec![Line::from("─".repeat(160)), Line::from("you> ")];
        term.resize_and_commit_and_draw(161, 20, &committed, &vp_161, Some((5, 1)))
            .unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));

        let text = vt.all_visible_text();
        assert!(
            text.lines().any(|l| l == "assistant> 当前分支是 模型选择。"),
            "assistant reply not cleanly aligned at column 0:\n{text}"
        );
        assert!(
            !text.contains("正在连接"),
            "old spinner stranded after 200->161 shrink:\n{text}"
        );
    }

    #[test]
    fn multiline_inner_cursor_and_popup_collapse_leave_zero_ghost_lines() {
        let mut vt = VirtualTerminal::new(60, 16);
        let mut term = InlineTerminal::new(Vec::<u8>::new(), 60, 16, false);

        // 5-row popup + 1 divider + 3-row multiline input (9 rows total), cursor on middle input row (row 7, col 8).
        let vp_open = vec![
            Line::from("▸ /model     switch model"),
            Line::from("  /agent     switch agent"),
            Line::from("  /effort    set effort"),
            Line::from("  /thinking  toggle thinking"),
            Line::from("  /copy      copy reply"),
            Line::from("─".repeat(59)),
            Line::from("you> line1"),
            Line::from("     line2"),
            Line::from("     line3"),
        ];
        term.draw(&vp_open, Some((8, 7))).unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));
        assert_eq!(term.viewport_height(), 9);
        assert_eq!(vt.cursor_pos(), (8, 7));

        // Popup closes -> collapses cleanly to 1 divider + 3 input rows = 4 rows, cursor at row 2 col 7.
        let vp_closed = vec![
            Line::from("─".repeat(59)),
            Line::from("you> line1"),
            Line::from("     line2"),
            Line::from("     line3"),
        ];
        term.draw(&vp_closed, Some((7, 2))).unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));
        assert_eq!(term.viewport_height(), 4);
        assert_eq!(vt.cursor_pos(), (7, 2));

        let text = vt.all_visible_text();
        assert!(!text.contains("/model"), "popup ghost row leaked:\n{text}");
        assert!(!text.contains("/copy"), "popup ghost row leaked:\n{text}");
        assert!(text.contains("you> line1"));
        assert!(text.contains("line2"));
        assert!(text.contains("line3"));
    }

    #[test]
    fn clear_screen_wipes_visible_screen_and_homes_cursor_cleanly() {
        let mut vt = VirtualTerminal::new(80, 12);
        let mut term = InlineTerminal::new(Vec::<u8>::new(), 80, 12, false);
        let dock = vec![Line::from("you> ")];

        term.commit_and_draw(&[Line::from("old conversation line")], &dock, Some((5, 0)))
            .unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));
        assert!(vt.screen_text().contains("old conversation line"));

        term.clear_screen().unwrap();
        term.commit_and_draw(
            &[
                Line::from("Herdr Bot · main"),
                Line::from("── Context cleared · started a fresh session (memory & running jobs kept) ──"),
            ],
            &dock,
            Some((5, 0)),
        )
        .unwrap();
        vt.feed(&std::mem::take(term.writer_mut()));

        let screen = vt.screen_text();
        assert!(!screen.contains("old conversation line"), "stale line survived clear_screen:\n{screen}");
        assert!(screen.contains("Herdr Bot · main"));
        assert!(screen.contains("Context cleared"));
        assert!(screen.contains("you>"));
    }
}
