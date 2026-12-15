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
        self.has_received_delta |= !cleaned.trim().is_empty();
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

/// Describes the first executable in a tool summary without evaluating shell syntax.
pub fn semantic_command_hint(command_summary: &str) -> Option<&'static str> {
    let mut remaining = command_summary;
    let mut program = command_program(&mut remaining)?;
    if matches!(basename(&program), "bash" | "zsh" | "sh" | "dash" | "ksh" | "fish") {
        let script = shell_command(remaining)?;
        program = command_program(&mut script.as_str())?;
    }

    match basename(&program) {
        "git" => Some("正在检查仓库状态"),
        "rg" | "grep" | "find" | "fd" | "ls" | "tree" => Some("正在检索代码与文件"),
        "sqlite3" | "psql" => Some("正在查询本地数据库"),
        "cargo" | "bun" | "npm" | "pnpm" | "yarn" | "pytest" | "tsc" | "go" | "make" => {
            Some("正在运行构建或测试")
        }
        "sed" | "nl" | "cat" | "head" | "tail" | "awk" => Some("正在阅读源码"),
        "curl" | "jq" | "python" | "python3" => Some("正在处理数据"),
        _ => None,
    }
}

fn basename(program: &str) -> &str {
    program.rsplit('/').next().unwrap_or(program)
}

fn command_program(input: &mut &str) -> Option<String> {
    loop {
        let word = next_shell_word(input)?;
        let is_assignment = word.split_once('=').is_some_and(|(name, _)| {
            let mut bytes = name.bytes();
            bytes.next().is_some_and(|b| b == b'_' || b.is_ascii_alphabetic())
                && bytes.all(|b| b == b'_' || b.is_ascii_alphanumeric())
        });
        if !is_assignment {
            return Some(word);
        }
    }
}

fn shell_command(mut input: &str) -> Option<String> {
    loop {
        let option = next_shell_word(&mut input)?;
        if matches!(option.as_str(), "--login" | "--noprofile" | "--norc") {
            continue;
        }
        let flags = option.strip_prefix('-')?;
        if flags.is_empty() || !flags.bytes().all(|b| b.is_ascii_alphabetic()) {
            return None;
        }
        if flags.contains('c') {
            return if input.trim_start().starts_with(['\'', '"']) {
                next_shell_word(&mut input)
            } else {
                // Providers can flatten shell argv without quoting the script argument.
                Some(input.to_owned())
            };
        }
    }
}

// Providers truncate summaries, so an unclosed final quote is permitted.
fn next_shell_word(input: &mut &str) -> Option<String> {
    let remaining = input.trim_start();
    let mut chars = remaining.char_indices();
    let mut word = String::new();
    let mut quote = None;
    while let Some((index, ch)) = chars.next() {
        match (quote, ch) {
            (Some(mark), ch) if ch == mark => quote = None,
            (None, '\'' | '"') => quote = Some(ch),
            (None, ch) if ch.is_whitespace() || matches!(ch, '|' | '&' | ';' | '(' | ')' | '<' | '>') => {
                *input = &remaining[index..];
                return (index != 0).then_some(word);
            }
            (None | Some('"'), '\\') => {
                if let Some((_, escaped)) = chars.next() {
                    if quote == Some('"') && !matches!(escaped, '$' | '`' | '"' | '\\' | '\n') {
                        word.push('\\');
                    }
                    if escaped != '\n' {
                        word.push(escaped);
                    }
                }
            }
            _ => word.push(ch),
        }
    }
    *input = "";
    (!remaining.is_empty()).then_some(word)
}

/// Provides a concise Chinese progress hint for common non-shell tools
/// (MCP resource queries, file reads, code search, edits, orchestration)
/// when the model does not emit plaintext `thinking_delta`.
pub fn semantic_tool_hint(tool_name: &str) -> Option<&'static str> {
    let trimmed = tool_name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "list_mcp_resources" | "list_mcp_resource_templates" | "read_mcp_resource" | "mcp_tool_call"
    ) || lower.starts_with("mcp_")
        || lower.starts_with("mcp__")
    {
        return Some("正在查询 MCP 资源");
    }
    match lower.as_str() {
        "read_file" | "read" | "view_file" | "view_file_outline" | "view_code_item" => {
            Some("正在阅读源码")
        }
        "grep_files" | "grep" | "grep_search" | "glob" | "find_by_name" | "list_dir" => {
            Some("正在检索代码与文件")
        }
        "file_change"
        | "edit_file"
        | "write_file"
        | "replace_file_content"
        | "multi_replace_file_content"
        | "write_to_file" => Some("正在修改文件"),
        "worker_dispatch" | "run_dispatch" => Some("正在派发后台任务"),
        "board_upsert_item" => Some("正在更新看板事项"),
        "memory_search" | "memory_recall" | "repo_pitfalls" => Some("正在检索记忆"),
        _ => None,
    }
}

/// Provides a concise stage hint when the model does not emit plaintext `thinking_delta`
/// (e.g., encrypted reasoning or tool-only reasoning).
pub fn stage_fallback_hint(
    phase: &str,
    has_running_command: bool,
    had_tool_activity: bool,
    active_tool: Option<&str>,
) -> Option<String> {
    match phase {
        "recalling" => Some("检索记忆中…".to_string()),
        "tool" => {
            if has_running_command {
                Some("执行命令中…".to_string())
            } else if let Some(tool) = active_tool {
                if let Some(hint) = semantic_tool_hint(tool) {
                    Some(hint.to_string())
                } else {
                    Some(format!("调用 {tool} 中…"))
                }
            } else {
                Some("调用工具中…".to_string())
            }
        }
        "thinking" if had_tool_activity => Some("正在整理工具结果…".to_string()),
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
    fn classifies_command_heads() {
        for (commands, hint) in [
            (&["git"][..], "正在检查仓库状态"),
            (&["rg", "grep", "find", "fd", "ls", "tree"][..], "正在检索代码与文件"),
            (&["sqlite3", "psql"][..], "正在查询本地数据库"),
            (&["cargo", "bun", "npm", "pnpm", "yarn", "pytest", "tsc", "go", "make"][..], "正在运行构建或测试"),
            (&["sed", "nl", "cat", "head", "tail", "awk"][..], "正在阅读源码"),
            (&["curl", "jq", "python", "python3"][..], "正在处理数据"),
        ] {
            for cmd in commands {
                assert_eq!(semantic_command_hint(&format!("{cmd} an argument")), Some(hint));
            }
        }
    }

    #[test]
    fn recognizes_wrapped_commands_and_environment_assignments() {
        for command in [
            r#"PATH="/path with spaces:$PATH" /bin/zsh -lc 'GIT_OPTIONAL_LOCKS=0 git status --short'"#,
            r#"bash --noprofile -l -c "LC_ALL=C /usr/bin/git status""#,
            "/bin/sh -c LC_ALL=C git status",
            "bash -lc 'GIT_OPTIONAL_LOCKS=0 git status --truncated",
            r#"A='one two' B=three\ four git|head"#,
        ] {
            assert_eq!(semantic_command_hint(command), Some("正在检查仓库状态"), "{command}");
        }
    }

    #[test]
    fn leaves_unknown_commands_unclassified() {
        for command in [
            "", "  ", "FLAG=", "nobody git status", "bash -lc", "zsh dev-script.sh",
            "echo 'rg needle' | grep needle", "# cargo test", "1BAD=x git status",
        ] {
            assert_eq!(semantic_command_hint(command), None, "{command}");
        }
    }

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

    #[test]
    fn classifies_common_non_shell_tools() {
        for tool in [
            "list_mcp_resources",
            "list_mcp_resource_templates",
            "mcp_tool_call",
            "mcp__herdr-bot__memory_search",
        ] {
            assert_eq!(semantic_tool_hint(tool), Some("正在查询 MCP 资源"), "{tool}");
        }
        for tool in ["read_file", "Read", "view_file"] {
            assert_eq!(semantic_tool_hint(tool), Some("正在阅读源码"), "{tool}");
        }
        for tool in ["grep_files", "Grep", "Glob"] {
            assert_eq!(semantic_tool_hint(tool), Some("正在检索代码与文件"), "{tool}");
        }
        assert_eq!(semantic_tool_hint("custom_unknown_tool"), None);
        assert_eq!(
            stage_fallback_hint("tool", false, true, Some("list_mcp_resources")).as_deref(),
            Some("正在查询 MCP 资源")
        );
        assert_eq!(
            stage_fallback_hint("tool", false, true, Some("custom_tool")).as_deref(),
            Some("调用 custom_tool 中…")
        );
    }
}
