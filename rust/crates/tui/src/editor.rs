use unicode_segmentation::UnicodeSegmentation;

use crate::text::{display_width, truncate_display_width};

pub const SLASH_COMMANDS: &[(&str, &str)] = &[
    ("/board", "Show Needs you, In progress, Planned and Closed"),
    ("/act", "/act <approve|start|defer|close|cancel> <#shortId|itemId> [choice]"),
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
    ("/model", "/model [agent|model|effort|reset]"),
    ("/agent", "/agent <id>"),
    ("/effort", "/effort <low|medium|high|xhigh|max|default>"),
    ("/dispatch", "/dispatch [agent] <repo_or_path> <task...>"),
    ("/thinking", "/thinking [summary|on|off]"),
    ("/stop", "Cancel the current reply"),
    ("/help", "Show available commands"),
    ("/exit", "Exit Herdr Bot TUI"),
    ("/quit", "Exit Herdr Bot TUI"),
];

/// Grapheme-aware input editor with CJK support, bracketed paste, Up/Down history,
/// and slash-command hint / Tab completion.
#[derive(Debug, Default)]
pub struct InputEditor {
    text: String,
    /// Byte index in `text`, always aligned on a grapheme cluster boundary.
    cursor: usize,
    history: Vec<String>,
    history_idx: Option<usize>,
    draft_backup: String,
}

impl InputEditor {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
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
    }

    pub fn insert_char(&mut self, ch: char) {
        if ch.is_control() && ch != '\n' {
            return;
        }
        self.history_idx = None;
        self.text.insert(self.cursor, ch);
        self.cursor += ch.len_utf8();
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
    }

    pub fn move_left(&mut self) {
        if self.cursor == 0 {
            return;
        }
        let prefix = &self.text[..self.cursor];
        if let Some((idx, _)) = prefix.grapheme_indices(true).next_back() {
            self.cursor = idx;
        }
    }

    pub fn move_right(&mut self) {
        if self.cursor >= self.text.len() {
            return;
        }
        let suffix = &self.text[self.cursor..];
        if let Some(g) = suffix.graphemes(true).next() {
            self.cursor += g.len();
        }
    }

    pub fn move_home(&mut self) {
        self.cursor = 0;
    }

    pub fn move_end(&mut self) {
        self.cursor = self.text.len();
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
        }
    }

    pub fn kill_to_start(&mut self) {
        if self.cursor == 0 {
            return;
        }
        self.history_idx = None;
        self.text.drain(..self.cursor);
        self.cursor = 0;
    }

    pub fn kill_to_end(&mut self) {
        if self.cursor >= self.text.len() {
            return;
        }
        self.history_idx = None;
        self.text.truncate(self.cursor);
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
    }

    pub fn submit(&mut self) -> String {
        let submitted = std::mem::take(&mut self.text);
        self.cursor = 0;
        self.history_idx = None;
        self.draft_backup.clear();
        let trimmed = submitted.trim();
        if !trimmed.is_empty()
            && self.history.last().map(String::as_str) != Some(trimmed)
        {
            self.history.push(trimmed.to_string());
            if self.history.len() > 200 {
                self.history.remove(0);
            }
        }
        submitted
    }

    /// Returns a matching slash-command hint when the user is typing a `/` command prefix.
    pub fn slash_hint(&self) -> Option<(&'static str, &'static str)> {
        if !self.text.starts_with('/') || self.text.contains(' ') || self.text.contains('\n') {
            return None;
        }
        SLASH_COMMANDS
            .iter()
            .copied()
            .find(|(cmd, _)| cmd.starts_with(&self.text))
    }

    /// Completes the current `/` prefix with the first matching command.
    pub fn tab_complete(&mut self) -> bool {
        if let Some((cmd, _)) = self.slash_hint()
            && self.text != cmd
        {
            self.text = cmd.to_string();
            self.cursor = self.text.len();
            return true;
        }
        false
    }

    /// Computes a single-line horizontally-scrolled view of the editor fitting inside `avail_cols`,
    /// returning `(visible_text, cursor_offset_cols)`.
    /// Multi-line drafts display line breaks as `↵` so the input dock stays single-row compact.
    pub fn render_window(&self, avail_cols: usize) -> (String, usize) {
        let budget = avail_cols.max(4);
        let display_before = self.text[..self.cursor].replace('\n', " ↵ ");
        let display_after = self.text[self.cursor..].replace('\n', " ↵ ");
        let full = format!("{display_before}{display_after}");
        let cursor_col = display_width(&display_before);
        let total_w = display_width(&full);

        if total_w <= budget {
            return (full, cursor_col);
        }

        // Scroll window horizontally so the cursor stays visible inside `budget`.
        let scroll_start = cursor_col.saturating_sub(budget.saturating_sub(2));
        let mut skipped = 0usize;
        let mut out = String::new();
        let mut used = 0usize;
        for g in full.graphemes(true) {
            let gw = display_width(g);
            if skipped < scroll_start {
                skipped += gw;
                continue;
            }
            if used + gw > budget {
                break;
            }
            out.push_str(g);
            used += gw;
        }
        let rel_cursor = cursor_col.saturating_sub(skipped).min(used);
        (truncate_display_width(&out, budget), rel_cursor)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn tab_completes_slash_commands() {
        let mut ed = InputEditor::new();
        ed.insert_str("/th");
        assert_eq!(ed.slash_hint().map(|(c, _)| c), Some("/thinking"));
        assert!(ed.tab_complete());
        assert_eq!(ed.text(), "/thinking");
    }
}
