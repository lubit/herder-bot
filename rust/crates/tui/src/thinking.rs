use std::time::{Duration, Instant};

use crate::text::{display_width, single_line, strip_vt};

const MAX_BUFFER_BYTES: usize = 4096;
const MIN_NEW_CLAUSE_COLS: usize = 10;
const UPDATE_THROTTLE: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ThinkingMode {
    #[default]
    Summary,
    On,
    Off,
}

impl ThinkingMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            ThinkingMode::Summary => "summary",
            ThinkingMode::On => "on",
            ThinkingMode::Off => "off",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "summary" | "preview" | "brief" => Some(ThinkingMode::Summary),
            "on" | "full" => Some(ThinkingMode::On),
            "off" | "none" => Some(ThinkingMode::Off),
            _ => None,
        }
    }
}

/// Stateful streaming thinking summary extractor (zero extra LLM calls).
/// Extracts either the latest Markdown heading / bold topic or the latest substantive
/// thought clause, with short-clause debouncing and throttled visual updates.
#[derive(Debug)]
pub struct ThinkingPreviewExtractor {
    buffer: String,
    cached_lines: Vec<String>,
    last_refresh: Option<Instant>,
    has_received_delta: bool,
}

impl Default for ThinkingPreviewExtractor {
    fn default() -> Self {
        Self::new()
    }
}

impl ThinkingPreviewExtractor {
    pub fn new() -> Self {
        Self {
            buffer: String::new(),
            cached_lines: Vec::new(),
            last_refresh: None,
            has_received_delta: false,
        }
    }

    pub fn reset(&mut self) {
        self.buffer.clear();
        self.cached_lines.clear();
        self.last_refresh = None;
        self.has_received_delta = false;
    }

    pub fn has_delta(&self) -> bool {
        self.has_received_delta
    }

    pub fn push(&mut self, delta: &str, now: Instant) -> bool {
        let cleaned = strip_vt(delta);
        if cleaned.is_empty() {
            return false;
        }
        self.has_received_delta = true;
        self.buffer.push_str(&cleaned);
        if self.buffer.len() > MAX_BUFFER_BYTES {
            let cut = self.buffer.len() - MAX_BUFFER_BYTES;
            let mut idx = cut;
            while idx < self.buffer.len() && !self.buffer.is_char_boundary(idx) {
                idx += 1;
            }
            self.buffer.drain(..idx);
        }

        let force = self.cached_lines.is_empty()
            || cleaned.contains('\n')
            || cleaned.contains("**");
        let elapsed_ok = self
            .last_refresh
            .map(|prev| now.saturating_duration_since(prev) >= UPDATE_THROTTLE)
            .unwrap_or(true);

        if !force && !elapsed_ok {
            return false;
        }

        let next = extract_summary_lines(&self.buffer);
        self.last_refresh = Some(now);
        if next != self.cached_lines && !next.is_empty() {
            self.cached_lines = next;
            true
        } else {
            false
        }
    }

    pub fn lines(&self, max_lines: usize) -> Vec<String> {
        if max_lines == 0 {
            return Vec::new();
        }
        if self.cached_lines.len() <= max_lines {
            return self.cached_lines.clone();
        }
        if max_lines == 1 && self.cached_lines.len() >= 2 {
            return vec![format!("{} — {}", self.cached_lines[0], self.cached_lines[1])];
        }
        self.cached_lines[..max_lines].to_vec()
    }
}

/// Provides a concise stage hint when the model does not emit plaintext `thinking_delta`
/// (e.g., encrypted reasoning or tool-only reasoning).
pub fn stage_fallback_hint(
    phase: &str,
    has_ephemeral_cmd: bool,
    had_tool_activity: bool,
    active_tool: Option<&str>,
) -> Option<String> {
    match phase {
        "recalling" => Some("检索记忆中…".to_string()),
        "tool" => {
            if has_ephemeral_cmd {
                Some("执行命令中…".to_string())
            } else if let Some(tool) = active_tool {
                Some(format!("调用 {tool} 中…"))
            } else {
                Some("调用工具中…".to_string())
            }
        }
        "thinking" if had_tool_activity => Some("整理工具结果中…".to_string()),
        _ => None,
    }
}

fn clean_md_inline(raw: &str) -> String {
    let trimmed = raw
        .trim()
        .trim_start_matches(['#', '>', '-', '*', '+', '•'])
        .trim();
    // Strip leading numbered list marker like "1. " or "2) "
    let without_num = strip_ordered_prefix(trimmed);
    let cleaned = without_num
        .replace("**", "")
        .replace("__", "")
        .replace('`', "");
    single_line(&cleaned)
}

fn strip_ordered_prefix(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0 && i < bytes.len() && (bytes[i] == b'.' || bytes[i] == b')') {
        let rest = &s[i + 1..];
        if rest.starts_with(' ') || rest.starts_with('\t') {
            return rest.trim_start();
        }
    }
    s
}

/// Scans backwards for the latest Markdown heading (`### Title`) or complete bold topic (`**Title**`),
/// returning `(topic_title, remaining_tail_after_topic)`.
fn find_latest_topic(text: &str) -> Option<(String, &str)> {
    // 1. Look for the last complete `**...**` span or `# Heading` line, choosing whichever appears later.
    let mut best_pos: Option<usize> = None;
    let mut best_topic: Option<(String, &str)> = None;

    // Scan lines for Markdown headings.
    let mut offset = 0usize;
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            let after_hashes = trimmed.trim_start_matches('#');
            if after_hashes.starts_with(' ') || after_hashes.starts_with('\t') {
                let title = clean_md_inline(after_hashes);
                if display_width(&title) >= 3 {
                    best_pos = Some(offset);
                    best_topic = Some((title, &text[offset + line.len()..]));
                }
            }
        }
        offset += line.len();
    }

    // Scan for complete `**...**` bold headers (very common in Codex reasoning summaries).
    let mut search_from = 0usize;
    while let Some(open_rel) = text[search_from..].find("**") {
        let open = search_from + open_rel;
        let body_start = open + 2;
        let Some(close_rel) = text[body_start..].find("**") else {
            break;
        };
        let close = body_start + close_rel;
        let candidate_raw = &text[body_start..close];
        if !candidate_raw.contains('\n') {
            let candidate = clean_md_inline(candidate_raw);
            let w = display_width(&candidate);
            if (3..=96).contains(&w) {
                let tail = &text[close + 2..];
                if best_pos.map(|p| open >= p).unwrap_or(true) {
                    best_pos = Some(open);
                    best_topic = Some((candidate, tail));
                }
            }
        }
        search_from = close + 2;
    }

    best_topic
}

fn split_clauses(text: &str) -> Vec<String> {
    let mut clauses = Vec::new();
    let mut current = String::new();
    let mut chars = text.chars().peekable();

    while let Some(ch) = chars.next() {
        if ch == '\n' {
            let cleaned = clean_md_inline(&current);
            if !cleaned.is_empty() {
                clauses.push(cleaned);
            }
            current.clear();
            continue;
        }
        current.push(ch);
        let sentence_end = matches!(ch, '。' | '！' | '？' | '；')
            || (matches!(ch, '.' | '!' | '?' | ';')
                && chars.peek().is_none_or(|next| next.is_whitespace()));
        if sentence_end {
            let cleaned = clean_md_inline(&current);
            if !cleaned.is_empty() {
                clauses.push(cleaned);
            }
            current.clear();
        }
    }

    let tail = clean_md_inline(&current);
    if !tail.is_empty() {
        clauses.push(tail);
    }
    clauses
}

fn pick_latest_clause(text: &str) -> Option<String> {
    let clauses = split_clauses(text);
    if clauses.is_empty() {
        return None;
    }
    let last = clauses.last()?;
    if display_width(last) >= MIN_NEW_CLAUSE_COLS || clauses.len() == 1 {
        return Some(last.clone());
    }
    // Debounce tiny newly-started fragments by holding the previous complete clause.
    Some(clauses[clauses.len() - 2].clone())
}

fn extract_summary_lines(buffer: &str) -> Vec<String> {
    if let Some((topic, tail)) = find_latest_topic(buffer) {
        if let Some(detail) = pick_latest_clause(tail)
            && detail != topic
            && display_width(&detail) >= MIN_NEW_CLAUSE_COLS
        {
            return vec![topic, detail];
        }
        return vec![topic];
    }
    pick_latest_clause(buffer).into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_latest_bold_topic_and_trailing_detail() {
        let mut ext = ThinkingPreviewExtractor::new();
        let t0 = Instant::now();
        ext.push("**Inspecting TUI renderer**\n\nChecking how tool_event writes to stdout.\n\n**Checking session pool**\n\nFound LIMIT 20 mismatch in brain.ts.", t0);
        let lines = ext.lines(2);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], "Checking session pool");
        assert!(lines[1].contains("LIMIT 20"));

        let compact = ext.lines(1);
        assert_eq!(compact.len(), 1);
        assert!(compact[0].contains("Checking session pool"));
    }

    #[test]
    fn debounces_tiny_new_clause_fragments_in_chinese_prose() {
        let mut ext = ThinkingPreviewExtractor::new();
        let t0 = Instant::now();
        ext.push("先检查 tui.ts 的渲染逻辑和光标回退处理。", t0);
        assert_eq!(ext.lines(1), vec!["先检查 tui.ts 的渲染逻辑和光标回退处理。"]);

        // Tiny newly-started fragment should not flicker away the previous sentence.
        ext.push("然后", t0 + Duration::from_millis(200));
        assert_eq!(ext.lines(1), vec!["先检查 tui.ts 的渲染逻辑和光标回退处理。"]);

        // Once the new clause has enough substance, smoothly advance to it.
        ext.push("分析 cli-session-pool.ts 的复用条件", t0 + Duration::from_millis(400));
        assert_eq!(ext.lines(1), vec!["然后分析 cli-session-pool.ts 的复用条件"]);
    }

    #[test]
    fn parses_three_thinking_modes() {
        assert_eq!(ThinkingMode::parse("summary"), Some(ThinkingMode::Summary));
        assert_eq!(ThinkingMode::parse("on"), Some(ThinkingMode::On));
        assert_eq!(ThinkingMode::parse("off"), Some(ThinkingMode::Off));
        assert_eq!(ThinkingMode::parse("bogus"), None);
    }
}
