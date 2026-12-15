use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// Theme-safe ANSI 16 semantic color palette (never hardcodes RGB backgrounds,
/// adapts cleanly to both light and dark terminals, and honors `NO_COLOR`).
#[derive(Debug, Clone, Copy)]
pub struct Palette {
    pub color: bool,
}

impl Palette {
    pub fn new(color: bool) -> Self {
        Self { color }
    }

    pub fn from_env() -> Self {
        let no_color = std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty());
        Self::new(!no_color)
    }

    pub fn plain(&self) -> Style {
        Style::default()
    }

    pub fn dim(&self) -> Style {
        if self.color {
            Style::default().add_modifier(Modifier::DIM)
        } else {
            Style::default()
        }
    }

    pub fn bold(&self) -> Style {
        if self.color {
            Style::default().add_modifier(Modifier::BOLD)
        } else {
            Style::default()
        }
    }

    pub fn italic(&self) -> Style {
        if self.color {
            Style::default().add_modifier(Modifier::ITALIC)
        } else {
            Style::default()
        }
    }

    pub fn thinking(&self) -> Style {
        if self.color {
            Style::default()
                .fg(Color::DarkGray)
                .add_modifier(Modifier::ITALIC)
        } else {
            Style::default()
        }
    }

    pub fn user_prompt(&self) -> Style {
        if self.color {
            Style::default()
                .fg(Color::Yellow)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
        }
    }

    pub fn assistant_label(&self) -> Style {
        if self.color {
            Style::default()
                .fg(Color::Cyan)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
        }
    }

    pub fn cyan(&self) -> Style {
        if self.color {
            Style::default().fg(Color::Cyan)
        } else {
            Style::default()
        }
    }

    pub fn cyan_bold(&self) -> Style {
        if self.color {
            Style::default()
                .fg(Color::Cyan)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
        }
    }

    pub fn green(&self) -> Style {
        if self.color {
            Style::default().fg(Color::Green)
        } else {
            Style::default()
        }
    }

    pub fn red(&self) -> Style {
        if self.color {
            Style::default().fg(Color::Red)
        } else {
            Style::default()
        }
    }

    pub fn red_bold(&self) -> Style {
        if self.color {
            Style::default()
                .fg(Color::Red)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
        }
    }

    pub fn yellow(&self) -> Style {
        if self.color {
            Style::default().fg(Color::Yellow)
        } else {
            Style::default()
        }
    }

    pub fn yellow_bold(&self) -> Style {
        if self.color {
            Style::default()
                .fg(Color::Yellow)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default()
        }
    }

    pub fn magenta(&self) -> Style {
        if self.color {
            Style::default().fg(Color::Magenta)
        } else {
            Style::default()
        }
    }

    pub fn blue(&self) -> Style {
        if self.color {
            Style::default().fg(Color::Blue)
        } else {
            Style::default()
        }
    }

    pub fn inline_code(&self) -> Style {
        if self.color {
            Style::default().fg(Color::Cyan)
        } else {
            Style::default()
        }
    }

    pub fn quote_bar(&self) -> Style {
        if self.color {
            Style::default()
                .fg(Color::Cyan)
                .add_modifier(Modifier::DIM)
        } else {
            Style::default()
        }
    }

    pub fn border(&self) -> Style {
        self.dim()
    }
}

pub fn osc_7501(state: &str) -> String {
    format!("\x1b]7501;{{\"app\":\"herdr-bot\",\"state\":\"{state}\"}}\x07")
}

/// Strips ANSI CSI/OSC/ESC control sequences and unsafe C0/C1 control characters,
/// while preserving `\n` and `\t` for multiline Markdown/code rendering.
pub fn strip_vt(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                // CSI: ESC [ ... final byte 0x40..=0x7E
                b'[' => {
                    i += 1;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                }
                // OSC: ESC ] ... BEL or ST (ESC \)
                b']' => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                // DCS / SOS / PM / APC: terminated by ST (ESC \)
                b'P' | b'X' | b'^' | b'_' => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                // Two-byte escape sequence
                _ => {
                    i += 1;
                }
            }
            continue;
        }

        let ch = input[i..].chars().next().unwrap();
        let len = ch.len_utf8();
        i += len;

        match ch {
            '\r' => {}
            '\n' | '\t' => out.push(ch),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }

    out
}

/// Sanitizes text into a guaranteed single-line string (zero newlines, tabs, or ANSI codes).
pub fn single_line(input: &str) -> String {
    let cleaned = strip_vt(input);
    let mut out = String::with_capacity(cleaned.len());
    let mut prev_space = false;
    for ch in cleaned.chars() {
        if ch.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub fn display_width(text: &str) -> usize {
    UnicodeWidthStr::width(text)
}

/// Truncates `text` strictly to `<= max_cols` terminal display columns on grapheme boundaries.
pub fn truncate_display_width(text: &str, max_cols: usize) -> String {
    if max_cols == 0 {
        return String::new();
    }
    if display_width(text) <= max_cols {
        return text.to_string();
    }
    if max_cols == 1 {
        return "…".to_string();
    }
    let budget = max_cols - 1;
    let mut width = 0usize;
    let mut out = String::new();
    for grapheme in text.graphemes(true) {
        let w = display_width(grapheme);
        if width + w > budget {
            break;
        }
        out.push_str(grapheme);
        width += w;
    }
    out.push('…');
    out
}

/// Soft-wraps a single styled `Line` into 1+ lines whose display width never exceeds `max_width`.
/// Continuation lines receive `continuation_prefix` styled with `continuation_style`.
pub fn wrap_styled_line(
    line: &Line<'static>,
    max_width: usize,
    continuation_prefix: &str,
    continuation_style: Style,
) -> Vec<Line<'static>> {
    let limit = max_width.max(1);
    let total: usize = line.spans.iter().map(|s| display_width(s.content.as_ref())).sum();
    if total <= limit {
        return vec![line.clone()];
    }

    let prefix_w = display_width(continuation_prefix);
    let effective_prefix = if prefix_w < limit {
        continuation_prefix
    } else {
        ""
    };
    let effective_prefix_w = display_width(effective_prefix);

    let mut out: Vec<Line<'static>> = Vec::new();
    let mut current_spans: Vec<Span<'static>> = Vec::new();
    let mut current_w = 0usize;

    let flush_current = |out: &mut Vec<Line<'static>>, spans: &mut Vec<Span<'static>>| {
        if spans.is_empty() {
            out.push(Line::default());
        } else {
            out.push(Line::from(std::mem::take(spans)));
        }
    };

    for span in &line.spans {
        let style = span.style;
        let mut buf = String::new();
        for g in span.content.as_ref().graphemes(true) {
            let gw = display_width(g);
            if current_w > 0 && current_w + gw > limit {
                if !buf.is_empty() {
                    current_spans.push(Span::styled(std::mem::take(&mut buf), style));
                }
                flush_current(&mut out, &mut current_spans);
                current_w = 0;
                if !effective_prefix.is_empty() {
                    current_spans.push(Span::styled(
                        effective_prefix.to_string(),
                        continuation_style,
                    ));
                    current_w = effective_prefix_w;
                }
                if g.chars().all(char::is_whitespace) {
                    continue;
                }
            }
            buf.push_str(g);
            current_w += gw;
        }
        if !buf.is_empty() {
            current_spans.push(Span::styled(buf, style));
        }
    }

    if !current_spans.is_empty() || out.is_empty() {
        flush_current(&mut out, &mut current_spans);
    }

    out
}

pub fn line_display_width(line: &Line<'_>) -> usize {
    line.spans
        .iter()
        .map(|s| display_width(s.content.as_ref()))
        .sum()
}

pub fn truncate_styled_line(line: &Line<'static>, max_cols: usize) -> Line<'static> {
    if max_cols == 0 {
        return Line::default();
    }
    if line_display_width(line) <= max_cols {
        return line.clone();
    }
    if max_cols == 1 {
        return Line::from(Span::raw("…"));
    }
    let budget = max_cols - 1;
    let mut width = 0usize;
    let mut out_spans = Vec::new();
    let mut last_style = Style::default();

    'outer: for span in &line.spans {
        last_style = span.style;
        let mut buf = String::new();
        for g in span.content.as_ref().graphemes(true) {
            let gw = display_width(g);
            if width + gw > budget {
                if !buf.is_empty() {
                    out_spans.push(Span::styled(buf, span.style));
                }
                break 'outer;
            }
            buf.push_str(g);
            width += gw;
        }
        if !buf.is_empty() {
            out_spans.push(Span::styled(buf, span.style));
        }
    }
    out_spans.push(Span::styled("…".to_string(), last_style));
    Line::from(out_spans)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_ansi_and_flattens_multiline_commands() {
        let dirty = "\x1b]52;c;evil\x07\x1b[31mpython3 -c \"\nprint('hi')\n\"\x1b[0m\r\n";
        assert_eq!(single_line(dirty), "python3 -c \" print('hi') \"");
        assert!(!single_line(dirty).contains('\n'));
    }

    #[test]
    fn truncates_cjk_and_graphemes_strictly_within_budget() {
        let text = "检查 tui.ts 渲染状态机和命令执行输出";
        let truncated = truncate_display_width(text, 14);
        assert!(display_width(&truncated) <= 14);
        assert!(truncated.ends_with('…'));
    }

    #[test]
    fn wraps_styled_line_with_hanging_indent() {
        let line = Line::from(vec![
            Span::raw("• "),
            Span::raw("这是一个很长的列表项用于测试软折行悬挂缩进效果"),
        ]);
        let wrapped = wrap_styled_line(&line, 16, "  ", Style::default());
        assert!(wrapped.len() >= 3);
        for wline in &wrapped {
            assert!(line_display_width(wline) <= 16);
        }
        assert!(wrapped[1].spans[0].content.starts_with("  "));
    }
}
