use std::cell::Cell;
use std::ops::Range;

use herdr_bot_protocol::ModelCatalog;
use unicode_segmentation::UnicodeSegmentation;

use crate::files::{FileIndex, escape_file_ref_path, unescape_file_ref_path};
use crate::text::display_width;

const FILE_REF_PREFIX: &str = "@file:";
const PATH_COMMANDS: &[&str] = &["/edit", "/files"];

pub const SLASH_COMMANDS: &[(&str, &str)] = &[
    ("/board", "Show Needs you, In progress, Planned and Closed"),
    (
        "/act",
        "/act <approve|start|defer|close|cancel> <#shortId|itemId> [choice]",
    ),
    ("/workers", "List active and recent Workers"),
    ("/runs", "/runs [open|all]"),
    ("/run", "/run <run_id>"),
    ("/answer", "/answer <Q#|qid> <choice#|text>"),
    ("/keep", "/keep <work_id|#N>"),
    ("/cancel", "/cancel <run_id|dispatch_id>"),
    ("/recall", "/recall [query]"),
    ("/skills", "List skills and autonomy levels"),
    ("/stats", "Show evolution stats"),
    ("/backfill", "/backfill [days]"),
    ("/new", "/new [thread]"),
    (
        "/clear",
        "Clear current session context (keeps memory & running jobs)",
    ),
    ("/home", "Switch back to this bot's Home Chat"),
    ("/model", "/model [agent|model|effort|reset]"),
    ("/agent", "/agent <id>"),
    ("/effort", "/effort <low|medium|high|xhigh|max|default>"),
    ("/dispatch", "/dispatch [agent] <repo_or_path> <task...>"),
    ("/thinking", "/thinking [summary|on|off]"),
    ("/approve", "/approve [once|session]"),
    ("/deny", "/deny [reason...]"),
    ("/permission", "/permission [none|ask|auto]"),
    ("/threads", "/threads [all] — List threads for this bot"),
    ("/switch", "/switch <chat_id|#N> — Switch to another thread"),
    (
        "/copy",
        "/copy [reply|code] — Copy latest reply or last code block",
    ),
    (
        "/files",
        "/files [path] — Browse files with yazi (or press Ctrl+O)",
    ),
    (
        "/edit",
        "/edit [path] — Edit a file or draft in an external editor (or press Ctrl+G)",
    ),
    ("/stop", "Cancel the current reply"),
    ("/help", "Show available commands"),
    ("/exit", "Exit Herdr Bot TUI"),
    ("/quit", "Exit Herdr Bot TUI"),
];

const COMMANDS_WITH_ARGS: &[&str] = &[
    "/act",
    "/runs",
    "/run",
    "/answer",
    "/keep",
    "/cancel",
    "/recall",
    "/backfill",
    "/new",
    "/model",
    "/agent",
    "/effort",
    "/dispatch",
    "/thinking",
    "/approve",
    "/deny",
    "/permission",
    "/threads",
    "/switch",
    "/copy",
    "/files",
    "/edit",
];

const FALLBACK_PROVIDERS: &[(&str, &str)] = &[
    ("codex", "Codex CLI"),
    ("claude", "Claude Code"),
    ("claude-carbon", "Claude Carbon"),
    ("agy", "Antigravity"),
    ("gemini", "Gemini CLI"),
    ("gateway", "Model Gateway"),
    ("auto", "Auto select"),
];

const FALLBACK_EFFORTS: &[(&str, &str)] = &[
    ("low", "低推理强度（更快）"),
    ("medium", "中推理强度（均衡）"),
    ("high", "高推理强度（更深入）"),
    ("xhigh", "超高推理强度"),
    ("max", "最大推理强度"),
    ("default", "恢复引擎默认推理强度"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoCandidate {
    pub name: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceCandidate {
    pub id: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalCandidate {
    pub id: String,
    pub detail: String,
}

#[derive(Debug, Clone, Default)]
pub struct CompletionSources {
    pub active_provider: String,
    pub model_catalog: Option<ModelCatalog>,
    pub repos: Vec<RepoCandidate>,
    pub spaces: Vec<SpaceCandidate>,
    pub terminals: Vec<TerminalCandidate>,
    pub files: FileIndex,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletionItem {
    pub label: String,
    pub detail: String,
    pub insert: String,
    pub append_space: bool,
    pub hint_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveCompletion {
    pub replace_start: usize,
    pub replace_end: usize,
    pub typed: String,
    pub items: Vec<CompletionItem>,
    pub selected: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedInput {
    /// Visible wrapped lines (length `1..=max_rows`).
    pub lines: Vec<String>,
    /// 0-based display column offset of cursor within `lines[cursor_row]`.
    pub cursor_col: usize,
    /// 0-based row index of cursor within `lines`.
    pub cursor_row: usize,
    /// Total visual rows across the entire draft before `max_rows` windowing.
    pub total_rows: usize,
    /// 1-based visual line number of the cursor across the entire draft.
    pub cursor_abs_row: usize,
}

#[derive(Debug, Clone)]
struct VisualRow {
    text: String,
    start_byte: usize,
    end_byte: usize,
    ends_logical_line: bool,
}

/// Grapheme-aware multi-line input editor with CJK soft-wrapping, bracketed paste,
/// Up/Down history & visual line navigation, and interactive slash/mention completion.
#[derive(Debug, Default)]
pub struct InputEditor {
    text: String,
    /// Byte index in `text`, always aligned on a grapheme cluster boundary.
    cursor: usize,
    history: Vec<String>,
    history_idx: Option<usize>,
    draft_backup: String,
    popup_selected: usize,
    popup_dismissed: bool,
    scroll_top: Cell<usize>,
}

impl InputEditor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    pub fn clear(&mut self) {
        self.text.clear();
        self.cursor = 0;
        self.history_idx = None;
        self.draft_backup.clear();
        self.reset_popup_state();
        self.scroll_top.set(0);
    }

    fn reset_popup_state(&mut self) {
        self.popup_selected = 0;
        self.popup_dismissed = false;
    }

    pub fn dismiss_popup(&mut self) {
        self.popup_dismissed = true;
    }

    pub fn insert_char(&mut self, ch: char) {
        if ch.is_control() && ch != '\n' {
            return;
        }
        self.history_idx = None;
        self.text.insert(self.cursor, ch);
        self.cursor += ch.len_utf8();
        self.reset_popup_state();
    }

    pub fn insert_str(&mut self, pasted: &str) {
        let normalized = pasted.replace("\r\n", "\n").replace('\r', "\n");
        let cleaned: String = normalized
            .chars()
            .filter(|&c| c == '\n' || c == '\t' || !c.is_control())
            .collect();
        if cleaned.is_empty() {
            return;
        }
        self.history_idx = None;
        self.text.insert_str(self.cursor, &cleaned);
        self.cursor += cleaned.len();
        self.reset_popup_state();
    }

    pub fn replace_draft(&mut self, draft: &str) {
        self.clear();
        self.insert_str(draft);
    }

    pub fn insert_file_refs(&mut self, paths: &[String]) {
        if paths.is_empty() {
            return;
        }
        let mut range =
            file_ref_at_cursor(&self.text, self.cursor).unwrap_or(self.cursor..self.cursor);
        if self.text[range.end..].starts_with(' ') {
            range.end += 1;
        }
        let mut replacement = String::new();
        if self.text[..range.start]
            .chars()
            .next_back()
            .is_some_and(|ch| !ch.is_whitespace())
        {
            replacement.push(' ');
        }
        for path in paths {
            replacement.push_str(FILE_REF_PREFIX);
            replacement.push_str(&escape_file_ref_path(path));
            replacement.push(' ');
        }
        self.cursor = range.start + replacement.len();
        self.text.replace_range(range, &replacement);
        self.history_idx = None;
        self.reset_popup_state();
    }

    pub fn move_left(&mut self) {
        if self.cursor == 0 {
            return;
        }
        let prefix = &self.text[..self.cursor];
        if let Some((idx, _)) = prefix.grapheme_indices(true).next_back() {
            self.cursor = idx;
            self.reset_popup_state();
        }
    }

    pub fn move_right(&mut self) {
        if self.cursor >= self.text.len() {
            return;
        }
        let suffix = &self.text[self.cursor..];
        if let Some(g) = suffix.graphemes(true).next() {
            self.cursor += g.len();
            self.reset_popup_state();
        }
    }

    pub fn move_home(&mut self) {
        self.cursor = 0;
        self.reset_popup_state();
    }

    pub fn move_end(&mut self) {
        self.cursor = self.text.len();
        self.reset_popup_state();
    }

    pub fn backspace(&mut self) {
        if self.cursor == 0 {
            return;
        }
        self.history_idx = None;
        let prefix = &self.text[..self.cursor];
        if let Some((idx, _)) = prefix.grapheme_indices(true).next_back() {
            self.text.drain(idx..self.cursor);
            self.cursor = idx;
            self.reset_popup_state();
        }
    }

    pub fn delete_forward(&mut self) {
        if self.cursor >= self.text.len() {
            return;
        }
        self.history_idx = None;
        let suffix = &self.text[self.cursor..];
        if let Some(g) = suffix.graphemes(true).next() {
            let len = g.len();
            self.text.drain(self.cursor..self.cursor + len);
            self.reset_popup_state();
        }
    }

    pub fn kill_to_start(&mut self) {
        if self.cursor == 0 {
            return;
        }
        self.history_idx = None;
        self.text.drain(..self.cursor);
        self.cursor = 0;
        self.reset_popup_state();
    }

    pub fn kill_to_end(&mut self) {
        if self.cursor >= self.text.len() {
            return;
        }
        self.history_idx = None;
        self.text.truncate(self.cursor);
        self.reset_popup_state();
    }

    pub fn delete_word_backward(&mut self) {
        if self.cursor == 0 {
            return;
        }
        self.history_idx = None;
        let prefix = &self.text[..self.cursor];
        let trimmed_end = prefix.trim_end_matches(char::is_whitespace).len();
        let word_start = prefix[..trimmed_end]
            .rfind(char::is_whitespace)
            .map(|i| i + prefix[i..].chars().next().map_or(1, char::len_utf8))
            .unwrap_or(0);
        self.text.drain(word_start..self.cursor);
        self.cursor = word_start;
        self.reset_popup_state();
    }

    pub fn history_prev(&mut self) {
        if self.history.is_empty() {
            return;
        }
        let next_idx = match self.history_idx {
            None => {
                self.draft_backup = self.text.clone();
                self.history.len() - 1
            }
            Some(0) => 0,
            Some(i) => i - 1,
        };
        self.history_idx = Some(next_idx);
        self.text = self.history[next_idx].clone();
        self.cursor = self.text.len();
        self.popup_selected = 0;
        self.popup_dismissed = true;
    }

    pub fn history_next(&mut self) {
        let Some(curr) = self.history_idx else {
            return;
        };
        if curr + 1 < self.history.len() {
            let next = curr + 1;
            self.history_idx = Some(next);
            self.text = self.history[next].clone();
        } else {
            self.history_idx = None;
            self.text = std::mem::take(&mut self.draft_backup);
        }
        self.cursor = self.text.len();
        self.popup_selected = 0;
        self.popup_dismissed = true;
    }

    /// Moves cursor up one visual row in multi-line / wrapped drafts; falls back to
    /// `history_prev` when on the first visual row or single-line input.
    pub fn move_up_or_history(&mut self, avail_cols: usize) {
        let (rows, abs_row, cursor_col) = self.layout_visual_rows(avail_cols);
        if rows.len() > 1 && abs_row > 0 {
            self.cursor = byte_offset_for_col(&self.text, &rows[abs_row - 1], cursor_col);
            self.reset_popup_state();
        } else {
            self.history_prev();
        }
    }

    /// Moves cursor down one visual row in multi-line / wrapped drafts; falls back to
    /// `history_next` when on the last visual row or single-line input.
    pub fn move_down_or_history(&mut self, avail_cols: usize) {
        let (rows, abs_row, cursor_col) = self.layout_visual_rows(avail_cols);
        if rows.len() > 1 && abs_row + 1 < rows.len() {
            self.cursor = byte_offset_for_col(&self.text, &rows[abs_row + 1], cursor_col);
            self.reset_popup_state();
        } else {
            self.history_next();
        }
    }

    pub fn submit(&mut self) -> String {
        let submitted = std::mem::take(&mut self.text);
        self.cursor = 0;
        self.history_idx = None;
        self.draft_backup.clear();
        self.reset_popup_state();
        self.scroll_top.set(0);
        let trimmed = submitted.trim();
        if !trimmed.is_empty() && self.history.last().map(String::as_str) != Some(trimmed) {
            self.history.push(trimmed.to_string());
            if self.history.len() > 200 {
                self.history.remove(0);
            }
        }
        submitted
    }

    /// Computes active completion candidates for the current cursor position unless dismissed.
    pub fn active_completion(&self, sources: &CompletionSources) -> Option<ActiveCompletion> {
        if self.popup_dismissed || self.text.is_empty() {
            return None;
        }
        let mut comp = compute_completion(&self.text, self.cursor, sources)?;
        if comp.items.is_empty() {
            return None;
        }
        comp.selected = self.popup_selected.min(comp.items.len() - 1);
        Some(comp)
    }

    pub fn popup_prev(&mut self, sources: &CompletionSources) -> bool {
        let Some(comp) = self.active_completion(sources) else {
            return false;
        };
        let len = comp.items.len();
        self.popup_selected = if comp.selected == 0 {
            len - 1
        } else {
            comp.selected - 1
        };
        true
    }

    pub fn popup_next(&mut self, sources: &CompletionSources) -> bool {
        let Some(comp) = self.active_completion(sources) else {
            return false;
        };
        self.popup_selected = (comp.selected + 1) % comp.items.len();
        true
    }

    /// Accepts the currently highlighted candidate (used by `Tab`). If the popup was dismissed,
    /// re-evaluates and accepts/reopens cleanly.
    pub fn accept_completion(&mut self, sources: &CompletionSources) -> bool {
        self.popup_dismissed = false;
        let Some(comp) = self.active_completion(sources) else {
            return false;
        };
        self.apply_completion_item(&comp)
    }

    /// Called on `Enter` when the popup is open: accepts the highlighted item when the user
    /// has not yet typed an exact match (or picked a mention prefix like `@repo:`); returns
    /// `false` when already complete so the caller proceeds to submit the input.
    pub fn try_accept_completion_on_enter(&mut self, sources: &CompletionSources) -> bool {
        // Keep Enter available for opening a new path or editing an empty draft.
        if path_command(&self.text).is_some() {
            return false;
        }
        let Some(comp) = self.active_completion(sources) else {
            return false;
        };
        let item = &comp.items[comp.selected];
        if item.hint_only {
            return false;
        }
        let exact_match = comp.typed == item.insert && !item.insert.ends_with(':');
        if exact_match {
            return false;
        }
        self.apply_completion_item(&comp)
    }

    fn apply_completion_item(&mut self, comp: &ActiveCompletion) -> bool {
        let item = &comp.items[comp.selected];
        if item.hint_only {
            return false;
        }
        let mut replacement = item.insert.clone();
        let suffix_starts_with_space = self.text[comp.replace_end..].starts_with(' ');
        let reuse_file_separator = item.append_space
            && suffix_starts_with_space
            && item.insert.starts_with(FILE_REF_PREFIX);
        let extend_quoted_directory = item.label.ends_with('/')
            && item.insert.starts_with(['\'', '"'])
            && path_command(&self.text).is_some();
        if item.append_space && !suffix_starts_with_space {
            replacement.push(' ');
        }
        self.text
            .replace_range(comp.replace_start..comp.replace_end, &replacement);
        self.cursor = comp.replace_start + replacement.len() + usize::from(reuse_file_separator)
            - usize::from(extend_quoted_directory);
        self.history_idx = None;
        self.reset_popup_state();
        true
    }

    /// Soft-wraps the current draft (supporting both explicit `\n` and long CJK/ASCII lines)
    /// into `1..=max_rows` visible rows with exact `(cursor_col, cursor_row)` positioning.
    pub fn render_wrapped(&self, avail_cols: usize, max_rows: usize) -> RenderedInput {
        let max_rows = max_rows.max(1);
        let (rows, abs_row, cursor_col) = self.layout_visual_rows(avail_cols);
        let total_rows = rows.len();

        let mut start = self.scroll_top.get();
        if total_rows <= max_rows {
            start = 0;
        } else {
            if abs_row < start {
                start = abs_row;
            } else if abs_row >= start + max_rows {
                start = abs_row + 1 - max_rows;
            }
            start = start.min(total_rows - max_rows);
        }
        self.scroll_top.set(start);

        let end = (start + max_rows).min(total_rows);
        let lines = rows[start..end].iter().map(|r| r.text.clone()).collect();

        RenderedInput {
            lines,
            cursor_col,
            cursor_row: abs_row.saturating_sub(start),
            total_rows,
            cursor_abs_row: abs_row + 1,
        }
    }

    fn layout_visual_rows(&self, avail_cols: usize) -> (Vec<VisualRow>, usize, usize) {
        let budget = avail_cols.max(4);
        let mut rows: Vec<VisualRow> = Vec::new();

        let mut seg_start = 0usize;
        for segment in self.text.split('\n') {
            if segment.is_empty() {
                rows.push(VisualRow {
                    text: String::new(),
                    start_byte: seg_start,
                    end_byte: seg_start,
                    ends_logical_line: true,
                });
            } else {
                let mut row_start = seg_start;
                let mut row_text = String::new();
                let mut row_w = 0usize;

                for (rel_idx, g) in segment.grapheme_indices(true) {
                    let abs_idx = seg_start + rel_idx;
                    let (disp, gw) = grapheme_display(g);
                    if !row_text.is_empty() && row_w + gw > budget {
                        rows.push(VisualRow {
                            text: std::mem::take(&mut row_text),
                            start_byte: row_start,
                            end_byte: abs_idx,
                            ends_logical_line: false,
                        });
                        row_start = abs_idx;
                        row_w = 0;
                    }
                    row_text.push_str(disp);
                    row_w += gw;
                }
                rows.push(VisualRow {
                    text: row_text,
                    start_byte: row_start,
                    end_byte: seg_start + segment.len(),
                    ends_logical_line: true,
                });
            }
            seg_start += segment.len() + 1; // +1 for '\n'
        }

        if rows.is_empty() {
            rows.push(VisualRow {
                text: String::new(),
                start_byte: 0,
                end_byte: 0,
                ends_logical_line: true,
            });
        }

        // Locate the visual row owning `self.cursor`.
        let mut cursor_row = rows.len() - 1;
        for (idx, row) in rows.iter().enumerate() {
            if self.cursor >= row.start_byte
                && (self.cursor < row.end_byte
                    || (self.cursor == row.end_byte && row.ends_logical_line))
            {
                cursor_row = idx;
                break;
            }
        }

        let owner = &rows[cursor_row];
        let clamped_cursor = self.cursor.clamp(owner.start_byte, owner.end_byte);
        let cursor_col = rendered_slice_width(&self.text[owner.start_byte..clamped_cursor]);

        (rows, cursor_row, cursor_col)
    }
}

fn grapheme_display(g: &str) -> (&str, usize) {
    if g == "\t" {
        ("  ", 2)
    } else {
        (g, display_width(g))
    }
}

fn rendered_slice_width(slice: &str) -> usize {
    slice.graphemes(true).map(|g| grapheme_display(g).1).sum()
}

fn byte_offset_for_col(full_text: &str, row: &VisualRow, target_col: usize) -> usize {
    let slice = &full_text[row.start_byte..row.end_byte];
    let mut col = 0usize;
    for (rel_idx, g) in slice.grapheme_indices(true) {
        let gw = grapheme_display(g).1;
        if col + gw > target_col {
            return row.start_byte + rel_idx;
        }
        col += gw;
    }
    row.end_byte
}

fn compute_completion(
    text: &str,
    cursor: usize,
    sources: &CompletionSources,
) -> Option<ActiveCompletion> {
    let before = &text[..cursor];

    if let Some((command, end)) = path_command(text)
        && cursor > end
    {
        return compute_path_completion(text, cursor, end, command == "/edit", sources);
    }

    // 1. Check `@repo:` / `@terminal:` / `@space:` (or `@` prefix) at cursor anywhere in text.
    if let Some(mention) = compute_mention_completion(text, cursor, sources) {
        return Some(mention);
    }

    // 2. Check `/` command & argument completion on the first line.
    if !text.starts_with('/') || before.contains('\n') {
        return None;
    }

    let first_ws = before.find(char::is_whitespace);
    if first_ws.is_none() {
        // Still typing the command name (`/mo`, `/th`, `/`, ...).
        let token_end = text[cursor..]
            .find(char::is_whitespace)
            .map(|rel| cursor + rel)
            .unwrap_or(text.len());
        let query = before.to_ascii_lowercase();
        let items: Vec<CompletionItem> = SLASH_COMMANDS
            .iter()
            .filter(|(cmd, _)| cmd.starts_with(&query))
            .map(|&(cmd, desc)| CompletionItem {
                label: cmd.to_string(),
                detail: desc.to_string(),
                insert: cmd.to_string(),
                append_space: COMMANDS_WITH_ARGS.contains(&cmd),
                hint_only: false,
            })
            .collect();
        return Some(ActiveCompletion {
            replace_start: 0,
            replace_end: token_end,
            typed: text[..token_end].to_string(),
            items,
            selected: 0,
        });
    }

    // Typing an argument to a slash command.
    let cmd_end = first_ws?;
    let cmd = &text[..cmd_end];
    let args_before = &before[cmd_end..];
    let ends_with_ws = args_before.ends_with(char::is_whitespace);

    let prior_tokens: Vec<&str> = args_before.split_whitespace().collect();
    let (arg_index, replace_start, typed_prefix) = if ends_with_ws {
        (prior_tokens.len(), cursor, "")
    } else {
        let start = before
            .rfind(char::is_whitespace)
            .map(|i| i + before[i..].chars().next().map_or(1, char::len_utf8))
            .unwrap_or(cmd_end);
        (
            prior_tokens.len().saturating_sub(1),
            start,
            &before[start..cursor],
        )
    };
    let replace_end = text[cursor..]
        .find(char::is_whitespace)
        .map(|rel| cursor + rel)
        .unwrap_or(text.len());
    let typed_full = &text[replace_start..replace_end];

    let candidates = match cmd {
        "/thinking" if arg_index == 0 => vec![
            (
                "summary".to_string(),
                "临时摘要，回复时自动清除（默认）".to_string(),
                false,
            ),
            ("on".to_string(), "永久输出完整思考过程".to_string(), false),
            (
                "off".to_string(),
                "隐藏思考预览，仅保留进度".to_string(),
                false,
            ),
        ],
        "/approve" if arg_index == 0 => vec![
            ("once".to_string(), "仅允许当前请求一次（默认）".to_string(), false),
            ("session".to_string(), "本会话按规则自动放行".to_string(), false),
        ],
        "/permission" if arg_index == 0 => vec![
            (
                "none".to_string(),
                "关闭审批，仅使用免审白名单".to_string(),
                false,
            ),
            (
                "ask".to_string(),
                "推荐：安全只读免审，其余交互审批（支持前缀放行）".to_string(),
                false,
            ),
            (
                "auto".to_string(),
                "高自治少弹窗（网关下可能自动放行写操作）".to_string(),
                false,
            ),
        ],
        "/copy" if arg_index == 0 => vec![
            (
                "reply".to_string(),
                "复制最近一条完整回复（默认）".to_string(),
                false,
            ),
            (
                "code".to_string(),
                "复制最近一条回复中的最后一个代码块".to_string(),
                false,
            ),
        ],
        "/agent" if arg_index == 0 => provider_candidates(sources, false),
        "/effort" if arg_index == 0 => effort_candidates(sources, &sources.active_provider),
        "/runs" if arg_index == 0 => vec![
            (
                "open".to_string(),
                "仅显示进行中/等待回答的 Runs".to_string(),
                false,
            ),
            (
                "all".to_string(),
                "显示全部 Runs（含已完成）".to_string(),
                false,
            ),
        ],
        "/act" if arg_index == 0 => vec![
            ("approve".to_string(), "批准待确认条目".to_string(), true),
            ("start".to_string(), "开始执行计划条目".to_string(), true),
            ("defer".to_string(), "延后条目".to_string(), true),
            ("close".to_string(), "关闭条目".to_string(), true),
            ("cancel".to_string(), "取消条目".to_string(), true),
        ],
        "/threads" if arg_index == 0 => {
            vec![("all".to_string(), "包含已归档线程".to_string(), false)]
        }
        "/model" => model_arg_candidates(sources, arg_index, &prior_tokens),
        _ => return None,
    };

    let items = filter_and_rank_items(candidates, typed_prefix);
    Some(ActiveCompletion {
        replace_start,
        replace_end,
        typed: typed_full.to_string(),
        items,
        selected: 0,
    })
}

fn path_command(text: &str) -> Option<(&str, usize)> {
    let input = text.trim_start();
    if !input.starts_with('/') {
        return None;
    }
    let end = input.find(char::is_whitespace).unwrap_or(input.len());
    let command = &input[..end];
    (PATH_COMMANDS.contains(&command) && !text.contains(['\n', '\r']))
        .then_some((command, text.len() - input.len() + end))
}

fn compute_path_completion(
    text: &str,
    cursor: usize,
    command_end: usize,
    edit: bool,
    sources: &CompletionSources,
) -> Option<ActiveCompletion> {
    let args = &text[command_end..];
    let path = args.trim_start();
    let replace_start = text.len() - path.len();
    if cursor < replace_start {
        return None;
    }
    let mut query = &text[replace_start..cursor];
    let quote = query.chars().next().filter(|&ch| matches!(ch, '\'' | '"'));
    if let Some(quote) = quote {
        query = &query[quote.len_utf8()..];
        // Recognize an optional closing quote, including after accepting a directory.
        query = query.trim_end().strip_suffix(quote).unwrap_or(query);
    }
    let file_ref = edit && query.starts_with(FILE_REF_PREFIX);
    let decoded;
    if file_ref {
        decoded = unescape_file_ref_path(&query[FILE_REF_PREFIX.len()..]);
        query = &decoded;
    }
    if query == "~" || query.starts_with("~/") || std::path::Path::new(query).is_absolute() {
        return None;
    }
    let items = sources
        .files
        .matches(query, 12)
        .into_iter()
        .map(|entry| {
            let mut path = entry.path.clone();
            if path == "~" || path.starts_with("~/") || (edit && path.starts_with(FILE_REF_PREFIX))
            {
                // Keep a literal workspace name from being interpreted as a prefix.
                path.insert_str(0, "./");
            }
            if file_ref {
                path = format!("{FILE_REF_PREFIX}{}", escape_file_ref_path(&path));
            }
            let insert = match quote {
                Some(quote) => format!("{quote}{path}{quote}"),
                None if path.trim() != path || path.starts_with(['\'', '"']) => {
                    format!("\"{path}\"")
                }
                None => path,
            };
            CompletionItem {
                label: entry.path.clone(),
                detail: if entry.is_dir {
                    "dir · Tab 继续浏览"
                } else {
                    "file"
                }
                .to_owned(),
                insert,
                append_space: false,
                hint_only: false,
            }
        })
        .collect();
    Some(ActiveCompletion {
        replace_start,
        replace_end: text.len(),
        typed: path.to_owned(),
        items,
        selected: 0,
    })
}

fn file_ref_at_cursor(text: &str, cursor: usize) -> Option<Range<usize>> {
    let mut start = text[..cursor].rfind('\n').map_or(0, |pos| pos + 1);
    while start <= cursor {
        let rest = &text[start..];
        let (end, is_file_ref) = if let Some(path) = rest.strip_prefix(FILE_REF_PREFIX) {
            (
                start + FILE_REF_PREFIX.len() + file_ref_path_end(path),
                true,
            )
        } else {
            (
                start + rest.find(char::is_whitespace).unwrap_or(rest.len()),
                false,
            )
        };
        if cursor <= end {
            return (is_file_ref && cursor > start).then_some(start..end);
        }
        start = end + text[end..].chars().next()?.len_utf8();
    }
    None
}

fn file_ref_path_end(path: &str) -> usize {
    let mut chars = path.char_indices().peekable();
    while let Some((offset, ch)) = chars.next() {
        if ch == '\\'
            && chars
                .peek()
                .is_some_and(|&(_, next)| matches!(next, '\\' | ' '))
        {
            chars.next();
        } else if ch.is_ascii_whitespace() {
            // Non-ASCII spaces can occur in file names without an escape.
            return offset;
        }
    }
    path.len()
}

fn compute_mention_completion(
    text: &str,
    cursor: usize,
    sources: &CompletionSources,
) -> Option<ActiveCompletion> {
    let before = &text[..cursor];
    let (token_start, token_end) = match file_ref_at_cursor(text, cursor) {
        Some(range) => (range.start, range.end),
        None => (
            before.rfind(char::is_whitespace).map_or(0, |i| {
                i + before[i..].chars().next().map_or(1, char::len_utf8)
            }),
            cursor
                + text[cursor..]
                    .find(char::is_whitespace)
                    .unwrap_or(text.len() - cursor),
        ),
    };
    let token_before = &before[token_start..cursor];
    if !token_before.starts_with('@') {
        return None;
    }
    let typed_full = &text[token_start..token_end];

    if let Some(query) = token_before.strip_prefix(FILE_REF_PREFIX) {
        let decoded = unescape_file_ref_path(query);
        let mut items: Vec<_> = sources
            .files
            .matches(&decoded, 12)
            .into_iter()
            .map(|entry| CompletionItem {
                label: entry.path.clone(),
                detail: if entry.is_dir {
                    "dir · Enter/Tab 继续浏览".to_owned()
                } else {
                    "file".to_owned()
                },
                insert: format!("{FILE_REF_PREFIX}{}", escape_file_ref_path(&entry.path)),
                append_space: !entry.is_dir,
                hint_only: false,
            })
            .collect();
        if sources.files.is_empty() && decoded.is_empty() {
            items.push(CompletionItem {
                label: "@file:<path>".to_owned(),
                detail: "输入文件路径，或按 Ctrl+O 打开 yazi".to_owned(),
                insert: FILE_REF_PREFIX.to_owned(),
                append_space: false,
                hint_only: true,
            });
        }
        return Some(ActiveCompletion {
            replace_start: token_start,
            replace_end: token_end,
            typed: typed_full.to_owned(),
            items,
            selected: 0,
        });
    }

    if let Some(query) = token_before.strip_prefix("@repo:") {
        let mut items = filter_mention_candidates(
            "@repo:",
            sources
                .repos
                .iter()
                .map(|r| (r.name.as_str(), r.detail.as_str())),
            query,
        );
        if items.is_empty() && query.is_empty() {
            items.push(CompletionItem {
                label: "@repo:<name>".to_string(),
                detail: "模板：输入仓库名（projects.md 暂无记录）".to_string(),
                insert: "@repo:".to_string(),
                append_space: false,
                hint_only: true,
            });
        }
        return Some(ActiveCompletion {
            replace_start: token_start,
            replace_end: token_end,
            typed: typed_full.to_string(),
            items,
            selected: 0,
        });
    }

    if let Some(query) = token_before.strip_prefix("@terminal:") {
        let mut items = filter_mention_candidates(
            "@terminal:",
            sources
                .terminals
                .iter()
                .map(|t| (t.id.as_str(), t.detail.as_str())),
            query,
        );
        if items.is_empty() && query.is_empty() {
            items.push(CompletionItem {
                label: "@terminal:<id>".to_string(),
                detail: "模板：输入终端 ID（当前无活跃 Worker 终端）".to_string(),
                insert: "@terminal:".to_string(),
                append_space: false,
                hint_only: true,
            });
        }
        return Some(ActiveCompletion {
            replace_start: token_start,
            replace_end: token_end,
            typed: typed_full.to_string(),
            items,
            selected: 0,
        });
    }

    if let Some(query) = token_before.strip_prefix("@space:") {
        let mut items = filter_mention_candidates(
            "@space:",
            sources
                .spaces
                .iter()
                .map(|s| (s.id.as_str(), s.detail.as_str())),
            query,
        );
        if items.is_empty() && query.is_empty() {
            items.push(CompletionItem {
                label: "@space:<space_id>".to_string(),
                detail: "模板：输入 Space ID（projects.md 暂无 Space 记录）".to_string(),
                insert: "@space:".to_string(),
                append_space: false,
                hint_only: true,
            });
        }
        return Some(ActiveCompletion {
            replace_start: token_start,
            replace_end: token_end,
            typed: typed_full.to_string(),
            items,
            selected: 0,
        });
    }

    // Typing `@`, `@r`, `@t`, `@s` before the colon -> offer mention prefix categories.
    let q_lower = token_before.to_ascii_lowercase();
    let prefixes = [
        (
            "@repo:",
            format!("引用仓库上下文（{} 个候选）", sources.repos.len()),
        ),
        (
            "@terminal:",
            format!("引用 Worker 终端（{} 个候选）", sources.terminals.len()),
        ),
        (
            "@space:",
            if sources.spaces.is_empty() {
                "引用 Space 空间（模板 @space:<id>）".to_string()
            } else {
                format!("引用 Space 空间（{} 个候选）", sources.spaces.len())
            },
        ),
        (
            FILE_REF_PREFIX,
            format!("引用工作区路径（{} 个候选）", sources.files.len()),
        ),
    ];
    let items: Vec<CompletionItem> = prefixes
        .into_iter()
        .filter(|(p, _)| p.starts_with(&q_lower))
        .map(|(p, detail)| CompletionItem {
            label: p.to_string(),
            detail,
            insert: p.to_string(),
            append_space: false,
            hint_only: false,
        })
        .collect();

    if items.is_empty() {
        return None;
    }
    Some(ActiveCompletion {
        replace_start: token_start,
        replace_end: token_end,
        typed: typed_full.to_string(),
        items,
        selected: 0,
    })
}

fn filter_mention_candidates<'a>(
    prefix: &str,
    entries: impl Iterator<Item = (&'a str, &'a str)>,
    query: &str,
) -> Vec<CompletionItem> {
    let q_lower = query.to_ascii_lowercase();
    let mut prefix_hits = Vec::new();
    let mut sub_hits = Vec::new();
    for (id, detail) in entries {
        let id_lower = id.to_ascii_lowercase();
        let detail_lower = detail.to_ascii_lowercase();
        let item = CompletionItem {
            label: format!("{prefix}{id}"),
            detail: detail.to_string(),
            insert: format!("{prefix}{id}"),
            append_space: true,
            hint_only: false,
        };
        if q_lower.is_empty() || id_lower.starts_with(&q_lower) {
            prefix_hits.push(item);
        } else if id_lower.contains(&q_lower) || detail_lower.contains(&q_lower) {
            sub_hits.push(item);
        }
    }
    prefix_hits.extend(sub_hits);
    prefix_hits
}

fn filter_and_rank_items(
    candidates: Vec<(String, String, bool)>,
    query: &str,
) -> Vec<CompletionItem> {
    let q_lower = query.to_ascii_lowercase();
    let mut prefix_hits = Vec::new();
    let mut sub_hits = Vec::new();
    for (val, detail, append_space) in candidates {
        let v_lower = val.to_ascii_lowercase();
        let item = CompletionItem {
            label: val.clone(),
            detail,
            insert: val,
            append_space,
            hint_only: false,
        };
        if q_lower.is_empty() || v_lower.starts_with(&q_lower) {
            prefix_hits.push(item);
        } else if v_lower.contains(&q_lower) {
            sub_hits.push(item);
        }
    }
    prefix_hits.extend(sub_hits);
    prefix_hits
}

fn provider_candidates(
    sources: &CompletionSources,
    append_space: bool,
) -> Vec<(String, String, bool)> {
    if let Some(catalog) = &sources.model_catalog
        && !catalog.providers.is_empty()
    {
        let mut ready = Vec::new();
        let mut unavailable = Vec::new();
        for p in &catalog.providers {
            let status = if p.installed {
                "ready"
            } else if p.id == "gateway" {
                "未配置"
            } else {
                "未安装"
            };
            let target = p
                .display_target
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|t| format!(" · {t}"))
                .unwrap_or_default();
            let detail = format!("[{status}] {}{target}", p.label);
            let row = (p.id.clone(), detail, append_space);
            if p.installed {
                ready.push(row);
            } else {
                unavailable.push(row);
            }
        }
        ready.extend(unavailable);
        return ready;
    }

    FALLBACK_PROVIDERS
        .iter()
        .map(|&(id, desc)| (id.to_string(), desc.to_string(), append_space))
        .collect()
}

fn model_candidates_for_provider(
    sources: &CompletionSources,
    provider_id: &str,
) -> Vec<(String, String, bool)> {
    let mut out = Vec::new();
    if let Some(catalog) = &sources.model_catalog
        && let Some(entry) = catalog.providers.iter().find(|p| p.id == provider_id)
    {
        for m in &entry.models {
            out.push((m.clone(), format!("{} 模型", entry.id), false));
        }
    }
    out.push(("default".to_string(), "使用引擎默认模型".to_string(), false));
    out
}

fn effort_candidates(
    sources: &CompletionSources,
    provider_id: &str,
) -> Vec<(String, String, bool)> {
    if let Some(catalog) = &sources.model_catalog
        && let Some(entry) = catalog.providers.iter().find(|p| p.id == provider_id)
        && !entry.supported_efforts.is_empty()
    {
        let mut out: Vec<(String, String, bool)> = entry
            .supported_efforts
            .iter()
            .map(|e| {
                let desc = FALLBACK_EFFORTS
                    .iter()
                    .find(|(k, _)| k == e)
                    .map(|(_, d)| (*d).to_string())
                    .unwrap_or_else(|| format!("{} 推理强度", entry.id));
                (e.clone(), desc, false)
            })
            .collect();
        out.push((
            "default".to_string(),
            "恢复引擎默认推理强度".to_string(),
            false,
        ));
        return out;
    }
    FALLBACK_EFFORTS
        .iter()
        .map(|&(k, d)| (k.to_string(), d.to_string(), false))
        .collect()
}

fn model_arg_candidates(
    sources: &CompletionSources,
    arg_index: usize,
    prior_tokens: &[&str],
) -> Vec<(String, String, bool)> {
    match arg_index {
        0 => {
            let mut out = vec![
                (
                    "agent".to_string(),
                    "切换智能体 (/model agent <id>)".to_string(),
                    true,
                ),
                (
                    "model".to_string(),
                    "切换当前智能体模型 (/model model <name>)".to_string(),
                    true,
                ),
                (
                    "effort".to_string(),
                    "设置推理强度 (/model effort <level>)".to_string(),
                    true,
                ),
                (
                    "reset".to_string(),
                    "重置智能体/模型/强度为默认".to_string(),
                    false,
                ),
            ];
            out.extend(provider_candidates(sources, true));
            out
        }
        1 => match prior_tokens.first().copied().unwrap_or("") {
            "agent" => provider_candidates(sources, false),
            "model" | "set" => model_candidates_for_provider(sources, &sources.active_provider),
            "effort" => effort_candidates(sources, &sources.active_provider),
            "reset" => Vec::new(),
            provider => model_candidates_for_provider(sources, provider),
        },
        2 => {
            let first = prior_tokens.first().copied().unwrap_or("");
            if matches!(first, "agent" | "model" | "set" | "effort" | "reset") {
                Vec::new()
            } else {
                effort_candidates(sources, first)
            }
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use herdr_bot_protocol::{ModelCatalogProvider, ModelSelection};

    use super::*;

    fn sample_sources() -> CompletionSources {
        CompletionSources {
            active_provider: "codex".into(),
            model_catalog: Some(ModelCatalog {
                active: ModelSelection {
                    provider: "codex".into(),
                    model: "gpt-6.2-sol".into(),
                    effort: "high".into(),
                },
                effective_effort: None,
                providers: vec![
                    ModelCatalogProvider {
                        id: "codex".into(),
                        label: "Codex".into(),
                        installed: true,
                        models: vec!["gpt-6.2-sol".into(), "gpt-5.4".into()],
                        supported_efforts: vec!["low".into(), "medium".into(), "high".into()],
                        launch_source: None,
                        display_target: Some("catpaw".into()),
                    },
                    ModelCatalogProvider {
                        id: "claude".into(),
                        label: "Claude Code".into(),
                        installed: true,
                        models: vec!["sonnet".into(), "opus".into()],
                        supported_efforts: vec!["medium".into(), "max".into()],
                        launch_source: None,
                        display_target: None,
                    },
                ],
                herdr_unintegrated: Vec::new(),
            }),
            repos: vec![
                RepoCandidate {
                    name: "herdr-bot".into(),
                    detail: "branch 模型选择".into(),
                },
                RepoCandidate {
                    name: "orca-core".into(),
                    detail: "branch main".into(),
                },
            ],
            spaces: vec![SpaceCandidate {
                id: "sp_work".into(),
                detail: "herdr-bot".into(),
            }],
            terminals: vec![TerminalCandidate {
                id: "t16f".into(),
                detail: "coordinator · running".into(),
            }],
            ..Default::default()
        }
    }

    #[test]
    fn handles_cjk_grapheme_cursor_and_backspace() {
        let mut ed = InputEditor::new();
        ed.insert_str("你好世界");
        assert_eq!(ed.text(), "你好世界");
        ed.move_left();
        ed.move_left();
        ed.insert_char('!');
        assert_eq!(ed.text(), "你好!世界");
        ed.backspace();
        assert_eq!(ed.text(), "你好世界");
    }

    #[test]
    fn preserves_multiline_bracketed_paste_and_history() {
        let mut ed = InputEditor::new();
        ed.insert_str("line1\r\nline2");
        assert_eq!(ed.text(), "line1\nline2");
        let submitted = ed.submit();
        assert_eq!(submitted, "line1\nline2");
        assert!(ed.is_empty());
        ed.history_prev();
        assert_eq!(ed.text(), "line1\nline2");
    }

    #[test]
    fn completion_popup_supports_slash_args_navigation_tab_enter_and_esc() {
        let sources = sample_sources();
        let mut ed = InputEditor::new();
        ed.insert_str("/th");
        let comp = ed.active_completion(&sources).unwrap();
        assert_eq!(comp.items[0].label, "/thinking");

        // Enter on incomplete prefix accepts `/thinking ` and immediately opens arg candidates.
        assert!(ed.try_accept_completion_on_enter(&sources));
        assert_eq!(ed.text(), "/thinking ");

        let arg_comp = ed.active_completion(&sources).unwrap();
        assert_eq!(arg_comp.items.len(), 3);
        assert_eq!(arg_comp.items[0].label, "summary");
        assert!(ed.popup_next(&sources));
        assert_eq!(ed.active_completion(&sources).unwrap().selected, 1);
        assert!(ed.popup_prev(&sources));
        assert_eq!(ed.active_completion(&sources).unwrap().selected, 0);

        // Esc closes popup without clearing draft.
        ed.dismiss_popup();
        assert!(ed.active_completion(&sources).is_none());
        assert_eq!(ed.text(), "/thinking ");

        // Tab reopens and accepts `summary`.
        assert!(ed.accept_completion(&sources));
        assert_eq!(ed.text(), "/thinking summary");
        // Now exact match -> Enter proceeds to submit (returns false).
        assert!(!ed.try_accept_completion_on_enter(&sources));

        // Dynamic `/model` chained completion: `/model co` -> `/model codex ` -> `gpt-6.2-sol`.
        ed.clear();
        ed.insert_str("/model co");
        assert!(ed.accept_completion(&sources));
        assert_eq!(ed.text(), "/model codex ");
        let m_comp = ed.active_completion(&sources).unwrap();
        assert!(m_comp.items.iter().any(|i| i.label == "gpt-6.2-sol"));
        assert!(ed.accept_completion(&sources));
        assert_eq!(ed.text(), "/model codex gpt-6.2-sol");
        // Typing space explicitly opens effort candidates without forcing an unwanted effort on double-Enter.
        ed.insert_char(' ');
        let e_comp = ed.active_completion(&sources).unwrap();
        assert!(e_comp.items.iter().any(|i| i.label == "high"));

        // History recall of slash commands suppresses popup so Up/Down continue browsing history.
        ed.clear();
        ed.insert_str("/board");
        ed.submit();
        ed.insert_str("/model");
        ed.submit();
        assert!(ed.is_empty());
        ed.move_up_or_history(40);
        assert_eq!(ed.text(), "/model");
        assert!(ed.active_completion(&sources).is_none());
        ed.move_up_or_history(40);
        assert_eq!(ed.text(), "/board");
        ed.move_down_or_history(40);
        assert_eq!(ed.text(), "/model");
    }

    #[test]
    fn mention_completion_handles_repo_terminal_space_and_empty_space_template() {
        let mut sources = sample_sources();
        let mut ed = InputEditor::new();
        ed.insert_str("请看 @repo:he");
        let comp = ed.active_completion(&sources).unwrap();
        assert_eq!(comp.items.len(), 1);
        assert_eq!(comp.items[0].label, "@repo:herdr-bot");
        assert!(ed.accept_completion(&sources));
        assert_eq!(ed.text(), "请看 @repo:herdr-bot ");

        ed.insert_str("@terminal:");
        let t_comp = ed.active_completion(&sources).unwrap();
        assert_eq!(t_comp.items[0].label, "@terminal:t16f");
        assert!(ed.accept_completion(&sources));
        assert_eq!(ed.text(), "请看 @repo:herdr-bot @terminal:t16f ");

        ed.insert_str("@space:");
        let s_comp = ed.active_completion(&sources).unwrap();
        assert_eq!(s_comp.items[0].label, "@space:sp_work");

        // When no spaces exist in projects.md, show template hint that does not block Enter.
        sources.spaces.clear();
        let empty_comp = ed.active_completion(&sources).unwrap();
        assert_eq!(empty_comp.items.len(), 1);
        assert!(empty_comp.items[0].hint_only);
        assert!(empty_comp.items[0].label.contains("@space:"));
        assert!(!ed.try_accept_completion_on_enter(&sources));
    }

    #[test]
    fn completes_files_command_and_offers_a_file_ref_hint_for_an_empty_index() {
        let mut editor = InputEditor::new();
        let sources = CompletionSources::default();
        editor.insert_str("/fil");
        assert!(editor.accept_completion(&sources));
        assert_eq!(editor.text(), "/files ");

        editor.clear();
        editor.insert_str("@f");
        assert!(editor.try_accept_completion_on_enter(&sources));
        assert_eq!(editor.text(), "@file:");
        let completion = editor.active_completion(&sources).unwrap();
        assert_eq!(completion.items.len(), 1);
        assert!(completion.items[0].hint_only);
        assert!(!editor.accept_completion(&sources));
        assert!(!editor.try_accept_completion_on_enter(&sources));
        editor.insert_char('x');
        assert!(editor.active_completion(&sources).is_none());
    }

    #[test]
    fn edit_and_files_complete_paths_only_on_tab() {
        let folder = "docs/CJK 子目录/";
        let filename = "docs/CJK 子目录/new file.md";
        let sources = CompletionSources {
            files: FileIndex {
                entries: [folder, filename, "new_file.md.bak"]
                    .into_iter()
                    .map(|path| crate::files::FileEntry {
                        path: path.to_owned(),
                        is_dir: path.ends_with('/'),
                    })
                    .collect(),
                truncated: false,
            },
            ..Default::default()
        };
        let mut editor = InputEditor::new();
        editor.insert_str("/edi");
        assert!(editor.accept_completion(&sources));
        assert_eq!(editor.text(), "/edit ");

        for command in PATH_COMMANDS {
            for draft in [format!("{command} "), format!("{command} new_file.md")] {
                editor.replace_draft(&draft);
                assert!(editor.active_completion(&sources).is_some());
                assert!(!editor.try_accept_completion_on_enter(&sources));
                assert_eq!(editor.text(), draft);
            }
            editor.replace_draft(command);
            assert!(!editor.try_accept_completion_on_enter(&sources));

            editor.replace_draft(&format!("{command} docs/CJK 子"));
            assert!(editor.accept_completion(&sources));
            assert_eq!(editor.text(), format!("{command} {folder}"));
            assert!(editor.accept_completion(&sources));
            assert_eq!(editor.text(), format!("{command} {filename}"));
            assert!(!editor.try_accept_completion_on_enter(&sources));

            for quote in ['\'', '"'] {
                editor.replace_draft(&format!("  {command} {quote}docs/CJK"));
                assert!(editor.accept_completion(&sources));
                assert_eq!(editor.text(), format!("  {command} {quote}{folder}{quote}"));
                assert_eq!(&editor.text[editor.cursor..], quote.to_string());
                assert!(!editor.try_accept_completion_on_enter(&sources));
                editor.insert_str("new f");
                assert!(editor.accept_completion(&sources));
                assert_eq!(
                    editor.text(),
                    format!("  {command} {quote}{filename}{quote}")
                );
            }
        }
    }

    #[test]
    fn edit_completion_replaces_entire_path_and_preserves_literal_names() {
        let sources = CompletionSources {
            files: FileIndex {
                entries: [
                    "my directory/文件.txt",
                    "@file:literal.md",
                    " trailing ",
                    "~",
                ]
                .into_iter()
                .map(|path| crate::files::FileEntry {
                    path: path.to_owned(),
                    is_dir: false,
                })
                .collect(),
                truncated: false,
            },
            ..Default::default()
        };
        let mut editor = InputEditor::new();
        editor.replace_draft(r#"/edit "my directory/旧 名.md"  "#);
        editor.cursor = r#"/edit "my directory/"#.len();
        assert!(editor.accept_completion(&sources));
        assert_eq!(editor.text(), r#"/edit "my directory/文件.txt""#);

        for (typed, expected) in [
            (
                r"/edit @file:my\ dir",
                r"/edit @file:my\ directory/文件.txt",
            ),
            ("/edit @file:lit", "/edit @file:./@file:literal.md"),
            ("/edit trail", r#"/edit " trailing ""#),
            ("/edit ./~", "/edit ./~"),
        ] {
            editor.replace_draft(typed);
            assert!(!editor.try_accept_completion_on_enter(&sources));
            assert!(editor.accept_completion(&sources));
            assert_eq!(editor.text(), expected);
        }
        for typed in ["/edit ~/", "/edit /", "/edit \nmy dir"] {
            editor.replace_draft(typed);
            assert!(editor.active_completion(&sources).is_none());
        }
    }

    #[test]
    fn replaces_draft_with_normalized_text_without_recording_history() {
        let mut editor = InputEditor::new();
        editor.insert_str("previous message");
        editor.submit();
        editor.insert_str("unsent draft");
        editor.history_prev();
        editor.popup_selected = 4;
        editor.scroll_top.set(2);
        editor.replace_draft("替换\r\n多行\r\t末尾\u{1b}");
        assert_eq!(editor.text(), "替换\n多行\n\t末尾");
        assert_eq!(editor.cursor, editor.text().len());
        assert_eq!(editor.history, ["previous message"]);
        assert_eq!(editor.history_idx, None);
        assert!(editor.draft_backup.is_empty());
        assert!(!editor.popup_dismissed);
        assert_eq!(editor.popup_selected, 0);
        assert_eq!(editor.scroll_top.get(), 0);
        editor.replace_draft("");
        assert!(editor.is_empty());
        assert_eq!(editor.cursor, 0);
        editor.history_prev();
        assert_eq!(editor.text(), "previous message");
    }

    #[test]
    fn file_completion_drills_into_escaped_directories_and_completes_a_file() {
        let folder = "docs/子 目录/";
        let filename = r"docs/子 目录/资料\版 本.md";
        let sources = CompletionSources {
            files: FileIndex {
                entries: [folder, filename, "docs/资料.md", "docs/子 目录/.hidden"]
                    .into_iter()
                    .map(|path| crate::files::FileEntry {
                        path: path.into(),
                        is_dir: path.ends_with('/'),
                    })
                    .collect(),
                truncated: false,
            },
            ..Default::default()
        };
        let mut editor = InputEditor::new();
        editor.insert_str("看 @file:docs/子");
        let completion = editor.active_completion(&sources).unwrap();
        assert_eq!(completion.items[0].label, folder);
        assert_eq!(completion.items[0].detail, "dir · Enter/Tab 继续浏览");
        assert!(!completion.items[0].append_space);
        assert!(editor.try_accept_completion_on_enter(&sources));
        assert_eq!(editor.text(), r"看 @file:docs/子\ 目录/");

        let completion = editor.active_completion(&sources).unwrap();
        assert_eq!(completion.items.len(), 1);
        assert_eq!(completion.items[0].label, filename);
        assert!(completion.items[0].append_space);
        editor.insert_str(r"资\\版");
        assert!(editor.accept_completion(&sources));
        assert_eq!(editor.text(), r"看 @file:docs/子\ 目录/资料\\版\ 本.md ");
        assert!(editor.active_completion(&sources).is_none());
    }

    #[test]
    fn file_completion_replaces_the_full_token_when_editing_in_the_middle() {
        let sources = CompletionSources {
            files: FileIndex {
                entries: vec![crate::files::FileEntry {
                    path: "my directory/文件.txt".into(),
                    is_dir: false,
                }],
                truncated: false,
            },
            ..Default::default()
        };
        let mut editor = InputEditor::new();
        editor.insert_str(r"Read @file:my\ directory/旧\ 名.md now");
        editor.cursor = r"Read @file:my\ directory/".len();
        assert!(editor.accept_completion(&sources));
        assert_eq!(editor.text(), r"Read @file:my\ directory/文件.txt now");
        assert_eq!(editor.cursor, r"Read @file:my\ directory/文件.txt ".len());
        assert!(editor.active_completion(&sources).is_none());
    }

    #[test]
    fn inserts_selected_file_refs_and_replaces_active_or_just_typed_refs() {
        let paths = ["docs/新 名/".into(), r"file\name.rs".into()];
        let inserted = r"@file:docs/新\ 名/ @file:file\\name.rs ";
        for (before, after) in [
            (r"read @file:docs/my\ ", "old.md now"),
            (r"read @file:docs/my\ old.md", " now"),
        ] {
            let mut editor = InputEditor::new();
            editor.insert_str(&format!("{before}{after}"));
            editor.cursor = before.len();
            editor.insert_file_refs(&paths);
            assert_eq!(editor.text(), format!("read {inserted}now"));
            assert_eq!(&editor.text()[editor.cursor..], "now");
        }

        let mut editor = InputEditor::new();
        editor.insert_str("他说你好");
        editor.move_left();
        editor.move_left();
        editor.insert_file_refs(&paths);
        assert_eq!(editor.text(), format!("他说 {inserted}你好"));
        assert_eq!(&editor.text()[editor.cursor..], "你好");
        editor.insert_file_refs(&[]);
        assert_eq!(editor.text(), format!("他说 {inserted}你好"));
    }

    #[test]
    fn inserts_before_a_file_ref_and_respects_escaped_token_boundaries() {
        let original = r"@file:dir\ @repo:literal\\ @file:old";
        let mut editor = InputEditor::new();
        editor.insert_str(original);
        editor.move_home();
        editor.insert_file_refs(&["first".into()]);
        assert_eq!(editor.text(), format!("@file:first {original}"));

        editor.move_end();
        editor.insert_file_refs(&["new".into()]);
        assert_eq!(
            editor.text(),
            r"@file:first @file:dir\ @repo:literal\\ @file:new "
        );
    }

    #[test]
    fn multiline_and_cjk_soft_wrap_computes_exact_cursor_and_scroll_window() {
        let mut ed = InputEditor::new();
        // Each CJK char is 2 columns -> width 8 fits 4 CJK chars per visual row.
        ed.insert_str("你好世界测试文本");
        let r = ed.render_wrapped(8, 4);
        assert_eq!(r.lines, vec!["你好世界", "测试文本"]);
        assert_eq!(r.cursor_row, 1);
        assert_eq!(r.cursor_col, 8);

        // Move left twice -> cursor before '文' (row 1, col 4).
        ed.move_left();
        ed.move_left();
        let r2 = ed.render_wrapped(8, 4);
        assert_eq!(r2.cursor_row, 1);
        assert_eq!(r2.cursor_col, 4);

        // Move up moves to row 0 col 4 (before '世'), not history!
        ed.move_up_or_history(8);
        let r3 = ed.render_wrapped(8, 4);
        assert_eq!(r3.cursor_row, 0);
        assert_eq!(r3.cursor_col, 4);
        ed.insert_char('!');
        assert_eq!(ed.text(), "你好!世界测试文本");

        // 6 explicit lines window cleanly to max 4 visible rows anchored around cursor.
        ed.clear();
        ed.insert_str("L1\nL2\nL3\nL4\nL5\nL6");
        let r_win = ed.render_wrapped(20, 4);
        assert_eq!(r_win.total_rows, 6);
        assert_eq!(r_win.lines, vec!["L3", "L4", "L5", "L6"]);
        assert_eq!(r_win.cursor_row, 3);
        assert_eq!(r_win.cursor_abs_row, 6);
        ed.move_home();
        let r_top = ed.render_wrapped(20, 4);
        assert_eq!(r_top.lines, vec!["L1", "L2", "L3", "L4"]);
        assert_eq!(r_top.cursor_row, 0);
        assert_eq!(r_top.cursor_abs_row, 1);
    }

    #[test]
    fn completion_includes_stage12_session_commands_and_threads_arg() {
        let sources = sample_sources();
        let mut ed = InputEditor::new();

        ed.insert_str("/cl");
        let comp = ed.active_completion(&sources).unwrap();
        assert_eq!(comp.items[0].label, "/clear");
        assert!(ed.accept_completion(&sources));
        assert_eq!(ed.text(), "/clear");

        ed.clear();
        ed.insert_str("/ho");
        let comp = ed.active_completion(&sources).unwrap();
        assert_eq!(comp.items[0].label, "/home");

        ed.clear();
        ed.insert_str("/sw");
        let comp = ed.active_completion(&sources).unwrap();
        assert_eq!(comp.items[0].label, "/switch");
        assert!(ed.accept_completion(&sources));
        assert_eq!(ed.text(), "/switch ");

        ed.clear();
        ed.insert_str("/thr");
        let comp = ed.active_completion(&sources).unwrap();
        assert_eq!(comp.items[0].label, "/threads");
        assert!(ed.accept_completion(&sources));
        assert_eq!(ed.text(), "/threads ");
        let arg_comp = ed.active_completion(&sources).unwrap();
        assert_eq!(arg_comp.items[0].label, "all");
    }
}
