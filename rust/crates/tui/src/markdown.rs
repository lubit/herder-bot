use std::sync::OnceLock;

use pulldown_cmark::{Alignment, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use syntect::parsing::{ParseState, ScopeStack, SyntaxReference, SyntaxSet};

use crate::text::{
    Palette, display_width, line_display_width, single_line, strip_vt, truncate_display_width,
    truncate_styled_line, wrap_styled_line,
};

static SYNTAX_SET: OnceLock<SyntaxSet> = OnceLock::new();

type TableCell = Vec<Span<'static>>;

fn syntax_set() -> &'static SyntaxSet {
    SYNTAX_SET.get_or_init(SyntaxSet::load_defaults_newlines)
}

fn resolve_syntax(lang: &str) -> Option<&'static SyntaxReference> {
    let ss = syntax_set();
    let token = lang
        .split(|c: char| c.is_whitespace() || c == ',' || c == '{')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if token.is_empty() {
        return None;
    }
    let mapped = match token.as_str() {
        "ts" | "tsx" | "typescript" | "mts" | "cts" => "js",
        "jsx" | "mjs" | "cjs" => "js",
        "toml" | "conf" | "cfg" => "ini",
        "zsh" | "shell" | "console" => "sh",
        "yml" => "yaml",
        "py" | "python3" => "py",
        "rs" => "rs",
        "md" => "md",
        other => other,
    };
    ss.find_syntax_by_token(mapped)
        .or_else(|| ss.find_syntax_by_name(mapped))
}

/// Maps syntect scope stack to theme-safe ANSI 16 foreground colors (Color::Reset background).
fn style_for_scopes(scopes: &ScopeStack, palette: Palette) -> Style {
    if !palette.color {
        return Style::default();
    }
    for scope in scopes.as_slice().iter().rev() {
        let name = scope.build_string();
        if name.starts_with("comment") {
            return palette.dim();
        }
        if name.starts_with("string") || name.starts_with("markup.inserted") {
            return palette.green();
        }
        if name.starts_with("markup.deleted") || name.starts_with("invalid") {
            return palette.red();
        }
        if name.starts_with("keyword") || name.starts_with("storage.type") || name.starts_with("storage.modifier") {
            return palette.magenta();
        }
        if name.starts_with("entity.name.function")
            || name.starts_with("support.function")
            || name.starts_with("variable.function")
        {
            return palette.cyan();
        }
        if name.starts_with("entity.name.type")
            || name.starts_with("entity.name.struct")
            || name.starts_with("entity.name.enum")
            || name.starts_with("entity.name.trait")
            || name.starts_with("support.type")
            || name.starts_with("constant")
        {
            return palette.yellow();
        }
        if name.starts_with("entity.name.tag") || name.starts_with("support.class") {
            return palette.blue();
        }
    }
    Style::default()
}

struct LineHighlighter {
    is_diff: bool,
    parse_state: Option<ParseState>,
    scope_stack: ScopeStack,
}

impl LineHighlighter {
    fn new(lang: &str) -> Self {
        let trimmed = lang.trim().to_ascii_lowercase();
        let is_diff = matches!(trimmed.as_str(), "diff" | "patch");
        let parse_state = if is_diff {
            None
        } else {
            resolve_syntax(&trimmed).map(ParseState::new)
        };
        Self {
            is_diff,
            parse_state,
            scope_stack: ScopeStack::new(),
        }
    }

    fn highlight_line(&mut self, raw_line: &str, palette: Palette) -> Vec<Span<'static>> {
        let line = strip_vt(raw_line).replace('\t', "    ");
        if !palette.color {
            return vec![Span::raw(line)];
        }
        if self.is_diff {
            let style = if line.starts_with("+++") || line.starts_with("---") || line.starts_with("diff ") {
                palette.yellow_bold()
            } else if line.starts_with("@@") {
                palette.cyan()
            } else if line.starts_with('+') {
                palette.green()
            } else if line.starts_with('-') {
                palette.red()
            } else {
                Style::default()
            };
            return vec![Span::styled(line, style)];
        }

        let Some(state) = self.parse_state.as_mut() else {
            return vec![Span::raw(line)];
        };

        let mut with_nl = String::with_capacity(line.len() + 1);
        with_nl.push_str(&line);
        with_nl.push('\n');

        let Ok(ops) = state.parse_line(&with_nl, syntax_set()) else {
            return vec![Span::raw(line)];
        };

        let mut spans: Vec<Span<'static>> = Vec::new();
        let mut cursor = 0usize;
        let max_len = line.len();

        for (pos, op) in ops {
            let clamped = pos.min(max_len);
            if clamped > cursor && line.is_char_boundary(cursor) && line.is_char_boundary(clamped) {
                let seg = &line[cursor..clamped];
                let style = style_for_scopes(&self.scope_stack, palette);
                push_merged_span(&mut spans, seg, style);
            }
            cursor = clamped;
            let _ = self.scope_stack.apply(&op);
        }
        if cursor < max_len && line.is_char_boundary(cursor) {
            let seg = &line[cursor..];
            let style = style_for_scopes(&self.scope_stack, palette);
            push_merged_span(&mut spans, seg, style);
        }
        if spans.is_empty() {
            spans.push(Span::raw(String::new()));
        }
        spans
    }
}

fn push_merged_span(spans: &mut Vec<Span<'static>>, text: &str, style: Style) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut()
        && last.style == style
    {
        last.content.to_mut().push_str(text);
        return;
    }
    spans.push(Span::styled(text.to_string(), style));
}

fn code_box_top(lang: &str, width: usize, palette: Palette) -> Line<'static> {
    let target = width.clamp(12, 88);
    let clean_lang = single_line(lang);
    let mut spans = Vec::new();
    if clean_lang.is_empty() {
        let fill = target.saturating_sub(1);
        spans.push(Span::styled(format!("╭{}", "─".repeat(fill)), palette.border()));
    } else {
        let label = truncate_display_width(&clean_lang, target.saturating_sub(6));
        let used = 2 + 1 + display_width(&label) + 1;
        let fill = target.saturating_sub(used);
        spans.push(Span::styled("╭─ ".to_string(), palette.border()));
        spans.push(Span::styled(label, palette.cyan_bold()));
        spans.push(Span::styled(format!(" {}", "─".repeat(fill)), palette.border()));
    }
    Line::from(spans)
}

fn code_box_bottom(width: usize, palette: Palette) -> Line<'static> {
    let target = width.clamp(12, 88);
    let fill = target.saturating_sub(1);
    Line::from(Span::styled(
        format!("╰{}", "─".repeat(fill)),
        palette.border(),
    ))
}

fn code_box_line(code_spans: Vec<Span<'static>>, width: usize, palette: Palette) -> Vec<Line<'static>> {
    let mut spans = Vec::with_capacity(code_spans.len() + 1);
    spans.push(Span::styled("│ ".to_string(), palette.border()));
    spans.extend(code_spans);
    let full = Line::from(spans);
    wrap_styled_line(&full, width.max(8), "│ ", palette.border())
}

fn markdown_parser(md: &str) -> Parser<'_> {
    Parser::new_ext(
        md,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS,
    )
}

/// Returns the last fenced or indented code block, removing one trailing newline.
pub fn extract_last_code_block(md: &str) -> Option<String> {
    let mut current: Option<String> = None;
    let mut last = None;
    for event in markdown_parser(md) {
        match event {
            Event::Start(Tag::CodeBlock(_)) => current = Some(String::new()),
            Event::Text(text) => {
                if let Some(code) = &mut current {
                    code.push_str(&text);
                }
            }
            Event::End(TagEnd::CodeBlock) => {
                if let Some(mut code) = current.take() {
                    if code.ends_with('\n') {
                        code.pop();
                    }
                    last = Some(code);
                }
            }
            _ => {}
        }
    }
    last
}

/// Renders a complete Markdown document (headings, lists, blockquotes, code blocks, GFM tables)
/// into wrapped `ratatui` `Line`s safe for `insert_before` scrollback output.
pub fn render_markdown(md: &str, width: usize, palette: Palette) -> Vec<Line<'static>> {
    let clean = strip_vt(md);
    let parser = markdown_parser(&clean);
    let mut out: Vec<Line<'static>> = Vec::new();
    let mut style_stack: Vec<Style> = vec![Style::default()];
    let mut current_spans: Vec<Span<'static>> = Vec::new();

    let mut quote_depth: usize = 0;
    let mut list_stack: Vec<Option<u64>> = Vec::new();
    let mut item_prefix_pending: Option<(String, String)> = None; // (first_line_prefix, cont_indent)
    let mut current_cont_indent = String::new();

    // Code block state
    let mut in_code_block = false;
    let mut code_lang = String::new();
    let mut code_buf = String::new();

    // Table state
    let mut in_table = false;
    let mut table_alignments: Vec<Alignment> = Vec::new();
    let mut table_headers: Vec<TableCell> = Vec::new();
    let mut table_rows: Vec<Vec<TableCell>> = Vec::new();
    let mut in_table_head = false;
    let mut current_row: Vec<TableCell> = Vec::new();
    let mut link_dest: Option<String> = None;
    let mut link_text = String::new();

    let current_style = |stack: &[Style]| -> Style {
        stack.iter().copied().fold(Style::default(), Style::patch)
    };

    let flush_line = |out: &mut Vec<Line<'static>>,
                      spans: &mut Vec<Span<'static>>,
                      quote_depth: usize,
                      item_prefix_pending: &mut Option<(String, String)>,
                      cont_indent: &str,
                      width: usize,
                      palette: Palette| {
        if spans.is_empty() {
            return;
        }
        let mut line_spans = Vec::new();
        let mut cont_prefix = String::new();
        let mut cont_style = Style::default();

        if quote_depth > 0 {
            let q = "│ ".repeat(quote_depth);
            line_spans.push(Span::styled(q.clone(), palette.quote_bar()));
            cont_prefix.push_str(&q);
            cont_style = palette.quote_bar();
        }
        if let Some((first_pfx, hang)) = item_prefix_pending.take() {
            line_spans.push(Span::styled(first_pfx, palette.cyan()));
            cont_prefix.push_str(&hang);
        } else if !cont_indent.is_empty() {
            line_spans.push(Span::raw(cont_indent.to_string()));
            cont_prefix.push_str(cont_indent);
        }

        line_spans.append(spans);
        let line = Line::from(line_spans);
        let wrapped = wrap_styled_line(&line, width.max(8), &cont_prefix, cont_style);
        out.extend(wrapped);
    };

    for event in parser {
        match event {
            Event::Start(tag) => match tag {
                Tag::Heading { level, .. } => {
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    if !out.is_empty() && !out.last().unwrap().spans.is_empty() {
                        out.push(Line::default());
                    }
                    let st = match level {
                        HeadingLevel::H1 | HeadingLevel::H2 => palette.cyan_bold(),
                        _ => palette.bold(),
                    };
                    style_stack.push(st);
                }
                Tag::Paragraph => {
                    if in_table {
                        continue;
                    }
                }
                Tag::BlockQuote(_) => {
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    quote_depth += 1;
                    style_stack.push(palette.italic());
                }
                Tag::List(start) => {
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    list_stack.push(start);
                }
                Tag::Item => {
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    let depth = list_stack.len().saturating_sub(1);
                    let indent = "  ".repeat(depth);
                    let marker = match list_stack.last_mut() {
                        Some(Some(num)) => {
                            let s = format!("{indent}{num}. ");
                            *num += 1;
                            s
                        }
                        _ => format!("{indent}• "),
                    };
                    let hang = " ".repeat(display_width(&marker));
                    current_cont_indent = hang.clone();
                    item_prefix_pending = Some((marker, hang));
                }
                Tag::CodeBlock(kind) => {
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    in_code_block = true;
                    code_buf.clear();
                    code_lang = match kind {
                        CodeBlockKind::Fenced(lang) => lang.to_string(),
                        CodeBlockKind::Indented => String::new(),
                    };
                }
                Tag::Table(aligns) => {
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    in_table = true;
                    table_alignments = aligns;
                    table_headers.clear();
                    table_rows.clear();
                }
                Tag::TableHead => {
                    in_table_head = true;
                    current_row.clear();
                }
                Tag::TableRow => {
                    current_row.clear();
                }
                Tag::Emphasis => style_stack.push(palette.italic()),
                Tag::Strong => style_stack.push(palette.bold()),
                Tag::Strikethrough => {
                    let st = if palette.color {
                        Style::default().add_modifier(Modifier::CROSSED_OUT | Modifier::DIM)
                    } else {
                        Style::default()
                    };
                    style_stack.push(st);
                }
                Tag::Link { dest_url, .. } => {
                    link_dest = Some(dest_url.to_string());
                    link_text.clear();
                    let st = if palette.color {
                        Style::default()
                            .fg(Color::Cyan)
                            .add_modifier(Modifier::UNDERLINED)
                    } else {
                        Style::default()
                    };
                    style_stack.push(st);
                }
                _ => {}
            },
            Event::End(tag_end) => match tag_end {
                TagEnd::Heading(level) => {
                    let title_w = line_display_width(&Line::from(current_spans.clone()));
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    style_stack.pop();
                    if level == HeadingLevel::H1 {
                        let rule_w = title_w.clamp(6, width.min(60));
                        out.push(Line::from(Span::styled(
                            "─".repeat(rule_w),
                            palette.border(),
                        )));
                    }
                }
                TagEnd::Paragraph => {
                    if in_table {
                        continue;
                    }
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                }
                TagEnd::BlockQuote(_) => {
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    quote_depth = quote_depth.saturating_sub(1);
                    style_stack.pop();
                }
                TagEnd::List(_) => {
                    list_stack.pop();
                    if list_stack.is_empty() {
                        current_cont_indent.clear();
                    }
                }
                TagEnd::Item => {
                    flush_line(
                        &mut out,
                        &mut current_spans,
                        quote_depth,
                        &mut item_prefix_pending,
                        &current_cont_indent,
                        width,
                        palette,
                    );
                    item_prefix_pending = None;
                }
                TagEnd::CodeBlock => {
                    in_code_block = false;
                    let mut hl = LineHighlighter::new(&code_lang);
                    out.push(code_box_top(&code_lang, width, palette));
                    let trimmed = code_buf.trim_end_matches('\n');
                    for raw_line in trimmed.split('\n') {
                        let spans = hl.highlight_line(raw_line, palette);
                        out.extend(code_box_line(spans, width, palette));
                    }
                    out.push(code_box_bottom(width, palette));
                    code_buf.clear();
                    code_lang.clear();
                }
                TagEnd::TableCell => {
                    let mut cell = std::mem::take(&mut current_spans);
                    // Entities can introduce controls after the Markdown input was sanitized.
                    for span in &mut cell {
                        if span.content.chars().any(char::is_control) {
                            span.content = strip_vt(&span.content).replace(['\n', '\t'], " ").into();
                        }
                    }
                    current_row.push(cell);
                }
                TagEnd::TableHead => {
                    table_headers = std::mem::take(&mut current_row);
                    in_table_head = false;
                }
                TagEnd::TableRow => {
                    if !in_table_head {
                        table_rows.push(std::mem::take(&mut current_row));
                    }
                }
                TagEnd::Table => {
                    in_table = false;
                    out.extend(render_gfm_table(
                        &table_headers,
                        &table_rows,
                        &table_alignments,
                        width,
                        palette,
                    ));
                    table_headers.clear();
                    table_rows.clear();
                    table_alignments.clear();
                }
                TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough => {
                    style_stack.pop();
                }
                TagEnd::Link => {
                    style_stack.pop();
                    if let Some(dest) = link_dest.take()
                        && !in_table
                    {
                        let dest_clean = single_line(&dest);
                        if !dest_clean.is_empty() && dest_clean != link_text.trim() {
                            push_merged_span(
                                &mut current_spans,
                                &format!(" ({dest_clean})"),
                                palette.dim(),
                            );
                        }
                    }
                    link_text.clear();
                }
                _ => {}
            },
            Event::Text(text) => {
                if in_code_block {
                    code_buf.push_str(text.as_ref());
                } else {
                    if link_dest.is_some() {
                        link_text.push_str(text.as_ref());
                    }
                    let st = current_style(&style_stack);
                    push_merged_span(&mut current_spans, text.as_ref(), st);
                }
            }
            Event::Code(code) => {
                if link_dest.is_some() {
                    link_text.push_str(code.as_ref());
                }
                let style = current_style(&style_stack);
                let code_style = style.patch(palette.inline_code());
                if palette.color {
                    let delimiter_style = style.patch(palette.dim());
                    push_merged_span(&mut current_spans, "`", delimiter_style);
                    push_merged_span(&mut current_spans, code.as_ref(), code_style);
                    push_merged_span(&mut current_spans, "`", delimiter_style);
                } else {
                    push_merged_span(&mut current_spans, &format!("`{code}`"), code_style);
                }
            }
            Event::TaskListMarker(checked) => {
                let box_str = if checked { "☑ " } else { "☐ " };
                if let Some((ref mut pfx, ref mut hang)) = item_prefix_pending {
                    let indent_len = pfx.len() - pfx.trim_start().len();
                    let indent = &pfx[..indent_len];
                    *pfx = format!("{indent}{box_str}");
                    *hang = " ".repeat(display_width(pfx));
                    current_cont_indent = hang.clone();
                } else {
                    push_merged_span(&mut current_spans, box_str, palette.cyan());
                }
            }
            Event::SoftBreak | Event::HardBreak if in_table => {
                push_merged_span(&mut current_spans, " ", current_style(&style_stack));
            }
            Event::SoftBreak => {
                push_merged_span(&mut current_spans, " ", current_style(&style_stack));
            }
            Event::HardBreak => {
                flush_line(
                    &mut out,
                    &mut current_spans,
                    quote_depth,
                    &mut item_prefix_pending,
                    &current_cont_indent,
                    width,
                    palette,
                );
            }
            Event::Rule => {
                flush_line(
                    &mut out,
                    &mut current_spans,
                    quote_depth,
                    &mut item_prefix_pending,
                    &current_cont_indent,
                    width,
                    palette,
                );
                let rule_w = width.clamp(8, 60);
                out.push(Line::from(Span::styled(
                    "─".repeat(rule_w),
                    palette.border(),
                )));
            }
            Event::Html(html) | Event::InlineHtml(html) => {
                let st = current_style(&style_stack);
                push_merged_span(&mut current_spans, html.as_ref(), st);
            }
            _ => {}
        }
    }

    flush_line(
        &mut out,
        &mut current_spans,
        quote_depth,
        &mut item_prefix_pending,
        &current_cont_indent,
        width,
        palette,
    );

    out
}

/// Renders a GFM table with exact `unicode-width` alignment (CJK-safe).
/// Gracefully degrades to key-value cards on narrow terminals where box-drawing won't fit.
fn render_gfm_table(
    headers: &[TableCell],
    rows: &[Vec<TableCell>],
    alignments: &[Alignment],
    width: usize,
    palette: Palette,
) -> Vec<Line<'static>> {
    let ncols = headers
        .len()
        .max(rows.iter().map(Vec::len).max().unwrap_or(0));
    if ncols == 0 || width == 0 {
        return Vec::new();
    }

    let mut col_widths = vec![1usize; ncols];
    for row in std::iter::once(headers).chain(rows.iter().map(Vec::as_slice)) {
        for (col_width, cell) in col_widths.iter_mut().zip(row) {
            let cell_width = cell.iter().map(|span| display_width(&span.content)).sum();
            *col_width = (*col_width).max(cell_width);
        }
    }

    let overhead = 3 * ncols + 1;
    let total_needed: usize = col_widths.iter().sum::<usize>() + overhead;

    // Narrow-terminal fallback: key-value card blocks when box columns cannot have >= 6 cols each.
    let min_box_width = overhead + ncols * 6;
    if width < min_box_width {
        return render_narrow_table_cards(headers, rows, width, palette);
    }

    // Proportionally shrink widest columns if needed while keeping >= 6 cols per column.
    if total_needed > width {
        let mut excess = total_needed - width;
        while excess > 0 {
            let Some((idx, &max_w)) = col_widths.iter().enumerate().max_by_key(|(_, w)| **w) else {
                break;
            };
            if max_w <= 6 {
                break;
            }
            col_widths[idx] -= 1;
            excess -= 1;
        }
    }

    let border_row = |left: &str, mid: &str, right: &str| -> Line<'static> {
        let mut s = String::new();
        s.push_str(left);
        for (i, &w) in col_widths.iter().enumerate() {
            if i > 0 {
                s.push_str(mid);
            }
            s.push_str(&"─".repeat(w + 2));
        }
        s.push_str(right);
        Line::from(Span::styled(s, palette.border()))
    };

    let render_row = |cells: &[TableCell], cell_style: Style| -> Vec<Line<'static>> {
        let mut wrapped_cols = Vec::with_capacity(ncols);
        let mut row_height = 1usize;

        for (i, &col_w) in col_widths.iter().enumerate() {
            let cell = Line::from(cells.get(i).cloned().unwrap_or_default());
            let wrapped_lines = wrap_styled_line(&cell, col_w, "", Style::default());
            row_height = row_height.max(wrapped_lines.len());
            wrapped_cols.push(wrapped_lines.into_iter());
        }

        let mut lines = Vec::with_capacity(row_height);
        for _ in 0..row_height {
            let mut spans = vec![Span::styled("│", palette.border())];
            for (i, (&col_w, wrapped)) in col_widths.iter().zip(&mut wrapped_cols).enumerate() {
                let mut segment = wrapped.next().unwrap_or_default();
                if line_display_width(&segment) > col_w {
                    segment = truncate_styled_line(&segment, col_w);
                }
                let align = alignments.get(i).copied().unwrap_or(Alignment::None);
                let padding = col_w.saturating_sub(line_display_width(&segment));
                let left = match align {
                    Alignment::Right => padding,
                    Alignment::Center => padding / 2,
                    _ => 0,
                };
                spans.push(Span::raw(" ".repeat(left + 1)));
                spans.extend(segment.spans.into_iter().map(|span| {
                    Span::styled(span.content, cell_style.patch(span.style))
                }));
                spans.push(Span::raw(" ".repeat(padding - left + 1)));
                spans.push(Span::styled("│", palette.border()));
            }
            lines.push(Line::from(spans));
        }
        lines
    };

    let mut out = Vec::new();
    out.push(border_row("┌", "┬", "┐"));
    if !headers.is_empty() {
        out.extend(render_row(headers, palette.cyan_bold()));
        out.push(border_row("├", "┼", "┤"));
    }
    for row in rows {
        out.extend(render_row(row, Style::default()));
    }
    out.push(border_row("└", "┴", "┘"));
    out
}

fn render_narrow_table_cards(
    headers: &[TableCell],
    rows: &[Vec<TableCell>],
    width: usize,
    palette: Palette,
) -> Vec<Line<'static>> {
    let continuation = if width >= 4 { "  " } else { "" };
    let key_style = palette.cyan_bold();
    let mut out = Vec::new();
    let sep = Line::from(Span::styled(
        "─".repeat(width.min(32)),
        palette.border(),
    ));
    for (idx, row) in rows.iter().enumerate() {
        if idx > 0 {
            out.push(sep.clone());
        }
        for (col, val) in row.iter().enumerate() {
            let mut spans = match headers.get(col).filter(|cell| !cell.is_empty()) {
                Some(key) => key.iter().map(|span| {
                    Span::styled(span.content.clone(), key_style.patch(span.style))
                }).collect(),
                None => vec![Span::styled("col", key_style)],
            };
            spans.push(Span::styled(": ", key_style));
            spans.extend(val.iter().cloned());
            let line = Line::from(spans);
            out.extend(
                wrap_styled_line(&line, width, continuation, Style::default())
                    .into_iter()
                    .map(|line| {
                        if line_display_width(&line) > width {
                            truncate_styled_line(&line, width)
                        } else {
                            line
                        }
                    }),
            );
        }
    }
    out
}

/// Two-tier streaming Markdown engine:
/// - Completed lines, syntax-highlighted code lines, and completed GFM tables commit immediately
///   to permanent scrollback via `insert_before` with zero duplication.
/// - The current incomplete line (or pending table indicator) renders live inside the inline
///   viewport so time-to-first-character is 0ms.
pub struct StreamingMarkdown {
    palette: Palette,
    assistant_prefix_emitted: bool,
    received_any_delta: bool,
    line_buf: String,
    mode: StreamMode,
}

enum StreamMode {
    Normal {
        /// Holds a single candidate table header line containing `|` until the next line
        /// confirms whether it's a GFM table separator (`| --- |`).
        pending_pipe_line: Option<String>,
    },
    CodeBlock {
        fence_char: char,
        fence_len: usize,
        highlighter: LineHighlighter,
    },
    Table {
        lines: Vec<String>,
    },
}

impl StreamingMarkdown {
    pub fn new(palette: Palette) -> Self {
        Self {
            palette,
            assistant_prefix_emitted: false,
            received_any_delta: false,
            line_buf: String::new(),
            mode: StreamMode::Normal {
                pending_pipe_line: None,
            },
        }
    }

    pub fn has_started_reply(&self) -> bool {
        self.received_any_delta
    }

    pub fn has_pending_output(&self) -> bool {
        !self.line_buf.is_empty()
            || match &self.mode {
                StreamMode::Normal { pending_pipe_line } => pending_pipe_line.is_some(),
                StreamMode::CodeBlock { .. } => true,
                StreamMode::Table { lines } => !lines.is_empty(),
            }
    }

    pub fn push(&mut self, raw_chunk: &str, width: usize) -> Vec<Line<'static>> {
        let clean = strip_vt(raw_chunk);
        if clean.is_empty() {
            return Vec::new();
        }
        self.received_any_delta = true;
        let mut committed = Vec::new();
        for ch in clean.chars() {
            if ch == '\n' {
                let completed = std::mem::take(&mut self.line_buf);
                self.process_completed_line(completed, width, &mut committed);
            } else {
                self.line_buf.push(ch);
            }
        }
        self.apply_assistant_header_if_needed(committed, width)
    }

    /// Commits any buffered incomplete tail/table/code block (used on turn completion
    /// or before a mid-turn ephemeral segment starts).
    pub fn flush(&mut self, width: usize) -> Vec<Line<'static>> {
        let mut committed = Vec::new();
        let tail = std::mem::take(&mut self.line_buf);

        let current_mode = std::mem::replace(
            &mut self.mode,
            StreamMode::Normal {
                pending_pipe_line: None,
            },
        );

        match current_mode {
            StreamMode::Normal { pending_pipe_line } => {
                if let Some(pipe_line) = pending_pipe_line {
                    self.emit_normal_line(&pipe_line, width, &mut committed);
                }
                if !tail.is_empty() {
                    self.emit_normal_line(&tail, width, &mut committed);
                }
            }
            StreamMode::CodeBlock {
                fence_char,
                fence_len,
                mut highlighter,
            } => {
                if !tail.is_empty() && !is_closing_fence(&tail, fence_char, fence_len) {
                    let spans = highlighter.highlight_line(&tail, self.palette);
                    committed.extend(code_box_line(spans, width, self.palette));
                }
                committed.push(code_box_bottom(width, self.palette));
            }
            StreamMode::Table { mut lines } => {
                if !tail.is_empty() {
                    if looks_like_table_row(&tail) {
                        lines.push(tail);
                        let table_md = lines.join("\n");
                        committed.extend(render_markdown(&table_md, width, self.palette));
                    } else {
                        let table_md = lines.join("\n");
                        committed.extend(render_markdown(&table_md, width, self.palette));
                        self.emit_normal_line(&tail, width, &mut committed);
                    }
                } else if !lines.is_empty() {
                    let table_md = lines.join("\n");
                    committed.extend(render_markdown(&table_md, width, self.palette));
                }
            }
        }

        self.apply_assistant_header_if_needed(committed, width)
    }

    /// Live preview lines rendered at the top of the inline viewport for the currently
    /// streaming (not yet newline-terminated) line or active table.
    pub fn active_preview(&self, width: usize) -> Vec<Line<'static>> {
        match &self.mode {
            StreamMode::Normal { pending_pipe_line } => {
                let mut lines = Vec::new();
                if let Some(pipe_line) = pending_pipe_line {
                    lines.extend(render_markdown(pipe_line, width, self.palette));
                }
                if !self.line_buf.is_empty() {
                    let preview = if self.line_buf.trim_start().starts_with("```")
                        || self.line_buf.trim_start().starts_with("~~~")
                    {
                        vec![Line::from(Span::styled(
                            self.line_buf.clone(),
                            self.palette.dim(),
                        ))]
                    } else {
                        render_markdown(&self.line_buf, width, self.palette)
                    };
                    lines.extend(preview);
                }
                if !self.assistant_prefix_emitted && !lines.is_empty() {
                    let starts_block = self
                        .line_buf
                        .trim_start()
                        .starts_with(['#', '`', '~', '|', '>', '-', '*']);
                    if starts_block {
                        let mut with_hdr = vec![Line::from(Span::styled(
                            "assistant>".to_string(),
                            self.palette.assistant_label(),
                        ))];
                        with_hdr.extend(lines);
                        return with_hdr;
                    }
                    let mut first = vec![Span::styled(
                        "assistant> ".to_string(),
                        self.palette.assistant_label(),
                    )];
                    first.extend(lines[0].spans.clone());
                    lines[0] = Line::from(first);
                }
                lines
            }
            StreamMode::CodeBlock {
                fence_char,
                fence_len,
                ..
            } => {
                if self.line_buf.is_empty() {
                    Vec::new()
                } else if is_closing_fence(&self.line_buf, *fence_char, *fence_len) {
                    vec![code_box_bottom(width, self.palette)]
                } else {
                    code_box_line(vec![Span::raw(self.line_buf.clone())], width, self.palette)
                }
            }
            StreamMode::Table { lines } => {
                vec![Line::from(Span::styled(
                    format!("  表格接收中… ({} 行)", lines.len()),
                    self.palette.dim(),
                ))]
            }
        }
    }

    fn apply_assistant_header_if_needed(
        &mut self,
        mut committed: Vec<Line<'static>>,
        width: usize,
    ) -> Vec<Line<'static>> {
        if self.assistant_prefix_emitted || committed.is_empty() {
            return committed;
        }
        self.assistant_prefix_emitted = true;
        // If the first committed line is a framed box/table/heading/blank, place `assistant>`
        // on its own crisp label line so box borders stay aligned at column 0.
        let first_text: String = committed[0]
            .spans
            .iter()
            .map(|s| s.content.as_ref())
            .collect();
        let trimmed = first_text.trim_start();
        let is_block_visual = trimmed.is_empty()
            || trimmed.starts_with(['╭', '┌', '│', '─', '•', '☑', '☐'])
            || committed.len() > 1
                && committed[1]
                    .spans
                    .first()
                    .is_some_and(|s| s.content.starts_with('─'));
        if is_block_visual {
            let mut out = Vec::with_capacity(committed.len() + 1);
            out.push(Line::from(Span::styled(
                "assistant>".to_string(),
                self.palette.assistant_label(),
            )));
            out.extend(committed);
            return out;
        }

        let mut spans = vec![Span::styled(
            "assistant> ".to_string(),
            self.palette.assistant_label(),
        )];
        spans.extend(committed[0].spans.clone());
        let wrapped_first = wrap_styled_line(&Line::from(spans), width.max(8), "", Style::default());
        committed.splice(0..1, wrapped_first);
        committed
    }

    fn process_completed_line(
        &mut self,
        line: String,
        width: usize,
        out: &mut Vec<Line<'static>>,
    ) {
        let mode = std::mem::replace(
            &mut self.mode,
            StreamMode::Normal {
                pending_pipe_line: None,
            },
        );

        match mode {
            StreamMode::CodeBlock {
                fence_char,
                fence_len,
                mut highlighter,
            } => {
                if is_closing_fence(&line, fence_char, fence_len) {
                    out.push(code_box_bottom(width, self.palette));
                    self.mode = StreamMode::Normal {
                        pending_pipe_line: None,
                    };
                } else {
                    let spans = highlighter.highlight_line(&line, self.palette);
                    out.extend(code_box_line(spans, width, self.palette));
                    self.mode = StreamMode::CodeBlock {
                        fence_char,
                        fence_len,
                        highlighter,
                    };
                }
            }
            StreamMode::Table { mut lines } => {
                if looks_like_table_row(&line) {
                    lines.push(line);
                    self.mode = StreamMode::Table { lines };
                } else {
                    let table_md = lines.join("\n");
                    out.extend(render_markdown(&table_md, width, self.palette));
                    self.mode = StreamMode::Normal {
                        pending_pipe_line: None,
                    };
                    self.process_completed_line(line, width, out);
                }
            }
            StreamMode::Normal { pending_pipe_line } => {
                if let Some(header_line) = pending_pipe_line {
                    if is_table_separator(&line) {
                        self.mode = StreamMode::Table {
                            lines: vec![header_line, line],
                        };
                        return;
                    }
                    self.emit_normal_line(&header_line, width, out);
                }

                if let Some((fence_char, fence_len, lang)) = parse_opening_fence(&line) {
                    out.push(code_box_top(&lang, width, self.palette));
                    self.mode = StreamMode::CodeBlock {
                        fence_char,
                        fence_len,
                        highlighter: LineHighlighter::new(&lang),
                    };
                    return;
                }

                if looks_like_table_row(&line) {
                    self.mode = StreamMode::Normal {
                        pending_pipe_line: Some(line),
                    };
                    return;
                }

                self.emit_normal_line(&line, width, out);
            }
        }
    }

    fn emit_normal_line(&self, line: &str, width: usize, out: &mut Vec<Line<'static>>) {
        if line.trim().is_empty() {
            out.push(Line::default());
            return;
        }
        let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
        let trimmed = &line[leading_spaces..];
        let is_list_item = trimmed.starts_with("- ")
            || trimmed.starts_with("* ")
            || trimmed.starts_with("+ ")
            || is_ordered_list_prefix(trimmed);
        if is_list_item && leading_spaces >= 2 {
            let extra_indent = " ".repeat((leading_spaces / 2) * 2);
            let inner_width = width.saturating_sub(extra_indent.len()).max(8);
            for rendered in render_markdown(trimmed, inner_width, self.palette) {
                let mut spans = Vec::with_capacity(rendered.spans.len() + 1);
                spans.push(Span::raw(extra_indent.clone()));
                spans.extend(rendered.spans);
                out.push(Line::from(spans));
            }
            return;
        }
        out.extend(render_markdown(line, width, self.palette));
    }
}

fn is_ordered_list_prefix(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    i > 0 && i + 1 < bytes.len() && bytes[i] == b'.' && bytes[i + 1] == b' '
}

fn parse_opening_fence(line: &str) -> Option<(char, usize, String)> {
    let trimmed = line.trim_start();
    let indent = line.len() - trimmed.len();
    if indent > 3 {
        return None;
    }
    let first = trimmed.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let count = trimmed.chars().take_while(|&c| c == first).count();
    if count < 3 {
        return None;
    }
    let info = trimmed[count..].trim();
    if first == '`' && info.contains('`') {
        return None;
    }
    Some((first, count, info.to_string()))
}

fn is_closing_fence(line: &str, fence_char: char, fence_len: usize) -> bool {
    let trimmed = line.trim_start();
    let indent = line.len() - trimmed.len();
    if indent > 3 {
        return false;
    }
    let count = trimmed.chars().take_while(|&c| c == fence_char).count();
    count >= fence_len && trimmed[count..].trim().is_empty()
}

fn looks_like_table_row(line: &str) -> bool {
    let trimmed = line.trim();
    !trimmed.is_empty() && trimmed.contains('|')
}

fn is_table_separator(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.contains('-') || !trimmed.contains('|') {
        return false;
    }
    let cells: Vec<&str> = trimmed
        .trim_matches('|')
        .split('|')
        .map(str::trim)
        .collect();
    !cells.is_empty()
        && cells.iter().all(|c| {
            !c.is_empty()
                && c.chars().all(|ch| matches!(ch, '-' | ':'))
                && c.contains('-')
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_last_fenced_or_indented_block_and_preserves_code_whitespace() {
        let fenced = "> ~~~~rust\n>     let x = 1;\n>\n> use_it(x);\n>\n> ~~~~";
        let indented = "    let x = 2;\n      use_it(x);\n";
        assert_eq!(
            extract_last_code_block(&format!("{indented}\n{fenced}")),
            Some("    let x = 1;\n\nuse_it(x);\n".to_string()),
        );
        assert_eq!(
            extract_last_code_block(&format!("{fenced}\n\n{indented}")),
            Some("let x = 2;\n  use_it(x);".to_string()),
        );
    }

    #[test]
    fn distinguishes_absent_empty_and_unclosed_code_blocks() {
        assert_eq!(extract_last_code_block("Use `cargo test`."), None);
        assert_eq!(extract_last_code_block("~~~\nold\n~~~\n\n~~~\n~~~"), Some(String::new()));
        assert_eq!(extract_last_code_block("~~~\r\n  中文"), Some("  中文".to_string()));
    }

    fn plain_lines(lines: &[Line<'_>]) -> Vec<String> {
        lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect::<String>())
            .collect()
    }

    #[test]
    fn renders_headings_code_blocks_with_highlighting_and_no_rgb_bg() {
        let md = "# 标题一\n\n```ts\nconst answer = 42; // ok\n```\n";
        let lines = render_markdown(md, 60, Palette::new(true));
        let text = plain_lines(&lines);
        assert!(text.iter().any(|l| l.contains("标题一")));
        assert!(text.iter().any(|l| l.starts_with("╭─ ts ")));
        assert!(text.iter().any(|l| l.contains("const answer = 42;")));
        assert!(text.iter().any(|l| l.starts_with('╰')));

        // Every span must keep Color::Reset (None) background for light/dark theme safety.
        for line in &lines {
            for span in &line.spans {
                assert!(span.style.bg.is_none(), "unexpected bg in span: {span:?}");
            }
        }
    }

    #[test]
    fn renders_diff_code_blocks_with_green_and_red() {
        let md = "```diff\n-old line\n+new line\n```\n";
        let lines = render_markdown(md, 60, Palette::new(true));
        let has_red = lines.iter().any(|l| {
            l.spans
                .iter()
                .any(|s| s.content.contains("-old") && s.style.fg == Some(Color::Red))
        });
        let has_green = lines.iter().any(|l| {
            l.spans
                .iter()
                .any(|s| s.content.contains("+new") && s.style.fg == Some(Color::Green))
        });
        assert!(has_red && has_green);
    }

    #[test]
    fn aligns_cjk_gfm_tables_and_degrades_on_narrow_terminals() {
        let md = "| 模块 | 状态 |\n| --- | ---: |\n| 渲染 | 完成 |\n| WS | ok |\n";
        let wide = render_markdown(md, 60, Palette::new(true));
        let wide_text = plain_lines(&wide);
        assert!(wide_text[0].starts_with('┌'));
        assert!(wide_text.last().unwrap().starts_with('└'));
        // All box rows must have identical visual width!
        let widths: Vec<usize> = wide_text.iter().map(|l| display_width(l)).collect();
        assert!(widths.iter().all(|&w| w == widths[0]), "misaligned table: {wide_text:?}");

        // Narrow terminal degrades cleanly into key-value cards instead of broken pipes.
        let narrow = render_markdown(md, 16, Palette::new(true));
        let narrow_text = plain_lines(&narrow);
        assert!(!narrow_text.iter().any(|l| l.contains('┌')));
        assert!(narrow_text.iter().any(|l| l.contains("模块: 渲染")));
        assert!(narrow_text.iter().any(|l| l.contains("状态: 完成")));
    }

    #[test]
    fn preserves_inline_styles_in_aligned_wrapped_tables_and_narrow_cards() {
        let md = "| *列名* | 说明 |\n| :---: | ---: |\n| **`甲乙丙丁戊己`** | ~~过期~~ *乙* |\n| 新 | **完成** |\n";
        let palette = Palette::new(true);

        let wide = render_markdown(md, 60, palette);
        let wide_text = plain_lines(&wide);
        assert_eq!(wide_text[3], "│ `甲乙丙丁戊己` │ 过期 乙 │");
        assert_eq!(wide_text[4], "│       新       │    完成 │");
        assert!(wide.iter().all(|line| line_display_width(line) == line_display_width(&wide[0])));

        let wrapped = render_markdown(md, 21, palette);
        assert!(wrapped.len() > wide.len());
        assert!(wrapped.iter().all(|line| line_display_width(line) == 21));
        let cards = render_markdown(md, 16, palette);
        assert!(plain_lines(&cards)[0].starts_with("列名: "));
        assert!(cards.iter().all(|line| line_display_width(line) <= 16));

        for output in [wide, wrapped, cards] {
            let spans: Vec<_> = output.iter().flat_map(|line| &line.spans).collect();
            let code: String = spans
                .iter()
                .filter(|span| {
                    span.style.fg == Some(Color::Cyan)
                        && span.style.add_modifier == Modifier::BOLD
                        && span.content.chars().all(|ch| "甲乙丙丁戊己".contains(ch))
                })
                .map(|span| span.content.as_ref())
                .collect();
            assert_eq!(code, "甲乙丙丁戊己");
            for (text, modifier) in [
                ("列名", Modifier::ITALIC),
                ("乙", Modifier::ITALIC),
                ("过期", Modifier::CROSSED_OUT),
                ("完成", Modifier::BOLD),
            ] {
                assert!(spans.iter().any(|span| {
                    span.content == text && span.style.add_modifier.contains(modifier)
                }), "missing style {modifier:?} for {text}");
            }
        }

        let no_color = render_markdown(md, 60, Palette::new(false));
        assert_eq!(plain_lines(&no_color), wide_text);
        assert!(no_color.iter().flat_map(|line| &line.spans).all(|span| span.style == Style::default()));
    }

    #[test]
    fn streaming_markdown_commits_cleanly_without_duplication() {
        let mut sm = StreamingMarkdown::new(Palette::new(false));
        let mut all = Vec::new();
        all.extend(sm.push("第一行", 60));
        assert!(all.is_empty());
        assert!(!sm.active_preview(60).is_empty());
        all.extend(sm.push("内容\n```rs\nfn main() {}\n```\n| A | B |\n| - | - |\n| 1 | 2 |\n尾行", 60));
        all.extend(sm.flush(60));
        let text = plain_lines(&all).join("\n");
        assert_eq!(text.matches("assistant>").count(), 1);
        assert_eq!(text.matches("第一行内容").count(), 1);
        assert_eq!(text.matches("fn main() {}").count(), 1);
        assert!(text.contains("┌"));
        assert!(text.contains("尾行"));
    }

    #[test]
    fn no_color_mode_emits_zero_color_styles() {
        let md = "## Heading\n\n> quote with `code`\n\n```rs\nlet x = 1;\n```\n";
        let lines = render_markdown(md, 60, Palette::new(false));
        for line in &lines {
            for span in &line.spans {
                assert_eq!(span.style, Style::default());
            }
        }
    }

    #[test]
    fn renders_blockquotes_nested_lists_tasklists_and_links() {
        let md = "> 引用内容\n\n- 父项\n  - 子项\n- [x] 已完成\n- [ ] 待办 [链接](https://example.com)\n\n---\n";
        let lines = render_markdown(md, 60, Palette::new(true));
        let joined = plain_lines(&lines).join("\n");
        assert!(joined.contains("│ 引用内容"));
        assert!(joined.contains("• 父项"));
        assert!(joined.contains("  • 子项"));
        assert!(joined.contains("☑ 已完成"));
        assert!(joined.contains("☐ 待办 链接 (https://example.com)"));
        assert!(joined.contains("────"));

        // Streamed nested list preserves indentation too.
        let mut sm = StreamingMarkdown::new(Palette::new(false));
        let mut streamed = sm.push("- Parent\n  - Child\n", 60);
        streamed.extend(sm.flush(60));
        let s_text = plain_lines(&streamed).join("\n");
        assert!(s_text.contains("• Parent"));
        assert!(s_text.contains("  • Child"));
    }

    #[test]
    fn streaming_code_block_closing_fence_without_trailing_newline_is_not_printed_as_code() {
        let mut sm = StreamingMarkdown::new(Palette::new(false));
        let mut lines = sm.push("```rust\nlet a = 1;\n```", 60);
        // Active preview should show bottom border instead of `│ ``` `.
        let preview = plain_lines(&sm.active_preview(60)).join("\n");
        assert!(!preview.contains("```"), "preview leaked closing fence: {preview}");
        assert!(preview.starts_with('╰'));

        lines.extend(sm.flush(60));
        let rendered = plain_lines(&lines);
        assert!(rendered.iter().any(|l| l.starts_with("╭─ rust")));
        assert!(rendered.iter().any(|l| l.contains("let a = 1;")));
        assert!(rendered.last().is_some_and(|l| l.starts_with('╰')));
        assert!(
            !rendered.iter().any(|l| l.contains("```")),
            "closing fence leaked into code box:\n{}",
            rendered.join("\n")
        );

        // Non-fence trailing code line without newline is still preserved on flush.
        let mut sm_unclosed = StreamingMarkdown::new(Palette::new(false));
        let mut unclosed = sm_unclosed.push("```rs\nlet b = 2;", 60);
        unclosed.extend(sm_unclosed.flush(60));
        let unclosed_text = plain_lines(&unclosed).join("\n");
        assert!(unclosed_text.contains("let b = 2;"));
        assert!(unclosed_text.contains('╰'));
    }

    #[test]
    fn single_line_delta_without_newline_marks_reply_started() {
        let mut sm = StreamingMarkdown::new(Palette::new(false));
        assert!(!sm.has_started_reply());
        // Pure ANSI escape chunk does not count as reply content.
        assert!(sm.push("\x1b[31m\x1b[0m", 80).is_empty());
        assert!(!sm.has_started_reply());

        // Single-line delta without `\n` buffers in `line_buf`, yet marks reply started.
        let c1 = sm.push("当前分支是 ", 80);
        assert!(c1.is_empty());
        assert!(sm.has_started_reply());
        let c2 = sm.push("`模型选择`。", 80);
        assert!(c2.is_empty());
        assert!(sm.has_started_reply());

        let flushed = sm.flush(80);
        let text = plain_lines(&flushed).join("\n");
        assert_eq!(text, "assistant> 当前分支是 `模型选择`。");
    }
}
