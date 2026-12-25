use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use herdr_bot_protocol::{PermissionMode, ToolEventPayload};
use serde_json::{Map, Value, json};

use crate::db::ConversationMessage;
use crate::effort::resolve_effective_effort;
use crate::redact::{redact_text, strip_vt};

pub const MAX_GEMINI_STDIN_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelStreamChunk {
    Delta {
        text: String,
    },
    ThinkingDelta {
        text: String,
        source: Option<String>,
    },
    ToolEvent(ToolEventPayload),
    Meta {
        provider: String,
        model: String,
    },
    SessionStatus {
        state: String,
        reused: Option<bool>,
        reason: Option<String>,
    },
}

#[derive(Debug, Clone)]
pub struct ModelStreamRequest {
    pub chat_id: String,
    pub turn_id: String,
    pub turn_kind: String,
    pub frozen_prefix: String,
    pub frozen_prefix_hash: String,
    pub dynamic_context: String,
    pub history: Vec<ConversationMessage>,
    pub history_turn_ids: Vec<String>,
    pub previous_turn_id: Option<String>,
    pub user_text: String,
    pub effort: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ParsedFrame {
    pub chunks: Vec<ModelStreamChunk>,
    pub completed: bool,
}

pub trait FrameParser: Send {
    fn parse(&mut self, frame: &Map<String, Value>) -> Result<Option<ParsedFrame>, String>;
}

pub fn as_obj(v: Option<&Value>) -> Option<&Map<String, Value>> {
    v.and_then(Value::as_object)
}

pub fn as_str(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).unwrap_or("")
}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if max_bytes == 0 {
        return "";
    }
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

pub fn build_follow_up_prompt_body(req: &ModelStreamRequest) -> String {
    let dynamic = req.dynamic_context.trim();
    if dynamic.is_empty() {
        req.user_text.clone()
    } else {
        format!("{dynamic}\n\n### Current Message\n{}", req.user_text)
    }
}

pub fn build_claude_prompt_body(req: &ModelStreamRequest) -> String {
    let mut sections: Vec<String> = Vec::new();
    let dynamic = req.dynamic_context.trim();
    if !dynamic.is_empty() {
        sections.push(dynamic.to_string());
    }
    if !req.history.is_empty() {
        let mut lines = vec!["### Conversation History".to_string()];
        for msg in &req.history {
            let role = if msg.role == "user" {
                "User"
            } else {
                "Assistant"
            };
            lines.push(format!("{role}: {}", msg.content));
        }
        sections.push(lines.join("\n"));
    }
    if sections.is_empty() {
        sections.push(req.user_text.clone());
    } else {
        sections.push(format!("### Current Message\n{}", req.user_text));
    }
    sections.join("\n\n")
}

fn join_non_empty(parts: &[&str]) -> String {
    parts
        .iter()
        .copied()
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub fn build_gemini_prompt(req: &ModelStreamRequest, max_bytes: usize) -> String {
    let prefix = req.frozen_prefix.trim();
    let dynamic = req.dynamic_context.trim();
    let current = if !prefix.is_empty() || !dynamic.is_empty() || !req.history.is_empty() {
        format!("### Current Message\n{}", req.user_text)
    } else {
        req.user_text.clone()
    };

    let history_lines: Vec<String> = req
        .history
        .iter()
        .map(|m| {
            let role = if m.role == "user" { "User" } else { "Assistant" };
            format!("{role}: {}", m.content)
        })
        .collect();

    let render = |lines: &[String], truncated: bool| -> String {
        let hist_block = if !lines.is_empty() {
            let mut v = vec!["### Conversation History".to_string()];
            if truncated {
                v.push("[older history truncated]".to_string());
            }
            v.extend(lines.iter().cloned());
            v.join("\n")
        } else if truncated {
            "### Conversation History\n[older history truncated]".to_string()
        } else {
            String::new()
        };
        join_non_empty(&[prefix, dynamic, &hist_block, &current])
    };

    let full = render(&history_lines, false);
    if full.len() <= max_bytes {
        return full;
    }

    for drop in 1..=history_lines.len() {
        let candidate = render(&history_lines[drop..], true);
        if candidate.len() <= max_bytes {
            return candidate;
        }
    }

    if current.len() >= max_bytes {
        return truncate_utf8_bytes(&req.user_text, max_bytes).to_string();
    }

    let prefix_budget = max_bytes.saturating_sub(current.len() + 4);
    let clipped_prefix = truncate_utf8_bytes(prefix, prefix_budget);
    let joined_base = join_non_empty(&[clipped_prefix, &current]);
    let rem = max_bytes.saturating_sub(joined_base.len() + 2);
    let clipped_dynamic = if rem > 0 {
        truncate_utf8_bytes(dynamic, rem)
    } else {
        ""
    };
    let final_prompt = join_non_empty(&[clipped_prefix, clipped_dynamic, &current]);
    truncate_utf8_bytes(&final_prompt, max_bytes).to_string()
}

pub fn stream_json_input(text: &str) -> String {
    let v = json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": [{ "type": "text", "text": text }]
        }
    });
    format!("{v}\n")
}

pub fn agy_stream_json_input(text: &str) -> String {
    let v = json!({
        "event": "user",
        "message": {
            "role": "user",
            "content": [{ "type": "text", "text": text }]
        }
    });
    format!("{v}\n")
}

const BASE_CLAUDE_MCP_ALLOWED_TOOLS: &[&str] = &["Read", "Glob", "Grep", "mcp__herdr-bot__*"];

pub fn extract_builtin_tool_names(rules: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for rule in rules {
        let trimmed = rule.trim_matches(' ');
        if trimmed.is_empty() {
            continue;
        }
        let name = trimmed
            .split_once('(')
            .map(|(n, _)| n)
            .unwrap_or(trimmed)
            .trim_matches(' ');
        if name.is_empty() || name.starts_with("mcp__") {
            continue;
        }
        if seen.insert(name.to_string()) {
            out.push(name.to_string());
        }
    }
    out
}

pub fn build_claude_allowed_tools(has_mcp: bool, extra_allowed_tools: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if has_mcp {
        for base in BASE_CLAUDE_MCP_ALLOWED_TOOLS {
            if seen.insert((*base).to_string()) {
                out.push((*base).to_string());
            }
        }
    }
    for entry in extra_allowed_tools {
        let trimmed = entry.trim_matches(' ');
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
pub struct ControlCanUseToolRequest {
    pub request_id: String,
    pub tool_name: String,
    pub display_name: String,
    pub input: Value,
    pub description: Option<String>,
    pub decision_reason: Option<String>,
    pub tool_use_id: Option<String>,
}

pub fn parse_control_request(frame: &Map<String, Value>) -> Option<ControlCanUseToolRequest> {
    if as_str(frame.get("type")) != "control_request" {
        return None;
    }
    let req = as_obj(frame.get("request"))?;
    if as_str(req.get("subtype")) != "can_use_tool" {
        return None;
    }
    let request_id = as_str(frame.get("request_id"));
    let tool_name = as_str(req.get("tool_name"));
    if request_id.is_empty() || tool_name.is_empty() {
        return None;
    }
    let display_name = {
        let d = as_str(req.get("display_name"));
        if d.is_empty() { tool_name } else { d }
    };
    let input = req.get("input").cloned().unwrap_or_else(|| json!({}));
    let description = {
        let d = as_str(req.get("description"));
        (!d.is_empty()).then(|| d.to_string())
    };
    let decision_reason = {
        let r = as_str(req.get("decision_reason"));
        (!r.is_empty()).then(|| r.to_string())
    };
    let tool_use_id = {
        let id = as_str(req.get("tool_use_id"));
        (!id.is_empty()).then(|| id.to_string())
    };
    Some(ControlCanUseToolRequest {
        request_id: request_id.to_string(),
        tool_name: tool_name.to_string(),
        display_name: display_name.to_string(),
        input,
        description,
        decision_reason,
        tool_use_id,
    })
}

pub fn control_response_allow(request_id: &str, updated_input: &Value) -> String {
    let v = json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": {
                "behavior": "allow",
                "updatedInput": updated_input,
            }
        }
    });
    format!("{v}\n")
}

pub fn control_response_deny(request_id: &str, message: &str) -> String {
    let v = json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": {
                "behavior": "deny",
                "message": message,
            }
        }
    });
    format!("{v}\n")
}

#[allow(clippy::too_many_arguments)]
pub fn claude_stream_args(
    provider_id: &str,
    model: &str,
    frozen_prefix: &str,
    effort: &str,
    strict_mcp: bool,
    mcp_config_path: Option<&Path>,
    extra_allowed_tools: &[String],
    extra_args: &[String],
    permission_mode: PermissionMode,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--input-format".to_string(),
        "stream-json".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--include-partial-messages".to_string(),
        "--permission-prompts".to_string(),
    ];
    match permission_mode {
        PermissionMode::None => {
            args.push("none".to_string());
        }
        PermissionMode::Ask => {
            args.push("host".to_string());
            args.push("--permission-prompt-tool".to_string());
            args.push("stdio".to_string());
        }
        PermissionMode::Auto => {
            args.push("host".to_string());
            args.push("--permission-mode".to_string());
            args.push("auto".to_string());
            args.push("--permission-prompt-tool".to_string());
            args.push("stdio".to_string());
        }
    }

    let has_mcp = mcp_config_path.is_some_and(Path::exists);
    let normalized_extra = build_claude_allowed_tools(false, extra_allowed_tools);

    if has_mcp && let Some(mcp) = mcp_config_path {
        let allowed = build_claude_allowed_tools(true, &normalized_extra);
        args.push("--mcp-config".to_string());
        args.push(mcp.display().to_string());
        args.push("--allowedTools".to_string());
        args.push(allowed.join(","));
    } else if permission_mode != PermissionMode::None {
        // Leave --tools unset in ask/auto mode so built-in tools remain visible and prompt via stdio.
        if !normalized_extra.is_empty() {
            args.push("--allowedTools".to_string());
            args.push(normalized_extra.join(","));
        }
    } else if !normalized_extra.is_empty() {
        let builtin_tools = extract_builtin_tool_names(&normalized_extra);
        args.push("--tools".to_string());
        args.push(builtin_tools.join(","));
        args.push("--allowedTools".to_string());
        args.push(normalized_extra.join(","));
    } else {
        args.push("--tools".to_string());
        args.push(String::new());
    }

    args.push("--no-session-persistence".to_string());
    args.push("--settings".to_string());
    args.push(r#"{"disableAllHooks":true}"#.to_string());

    if strict_mcp {
        args.push("--strict-mcp-config".to_string());
    }
    if !model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(model.trim().to_string());
    }
    let eff = resolve_effective_effort(provider_id, effort);
    if !eff.applied.is_empty() {
        args.push("--effort".to_string());
        args.push(eff.applied);
    }
    args.push("--append-system-prompt".to_string());
    args.push(frozen_prefix.to_string());
    args.extend(extra_args.iter().cloned());
    args
}

pub fn agy_stream_args(model: &str, effort: &str, extra_args: &[String]) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--input-format".to_string(),
        "stream-json".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--disable-slash-commands".to_string(),
    ];
    if !model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(model.trim().to_string());
    }
    let eff = resolve_effective_effort("agy", effort);
    if !eff.applied.is_empty() {
        args.push("--effort".to_string());
        args.push(eff.applied);
    }
    args.extend(extra_args.iter().cloned());
    args
}

pub fn gemini_stream_args(model: &str, extra_args: &[String]) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        String::new(),
        "-o".to_string(),
        "stream-json".to_string(),
        "--approval-mode".to_string(),
        "plan".to_string(),
        "--skip-trust".to_string(),
    ];
    if !model.trim().is_empty() {
        args.push("-m".to_string());
        args.push(model.trim().to_string());
    }
    args.extend(extra_args.iter().cloned());
    args
}

pub fn carbon_env_overrides(base_env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let existing = base_env
        .get("NO_PROXY")
        .or_else(|| base_env.get("no_proxy"))
        .map(String::as_str)
        .unwrap_or("");
    let mut hosts: Vec<String> = existing
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    for required in ["127.0.0.1", "localhost"] {
        if !hosts.iter().any(|h| h == required) {
            hosts.push(required.to_string());
        }
    }
    let no_proxy = hosts.join(",");
    out.insert("NO_PROXY".to_string(), no_proxy.clone());
    out.insert("no_proxy".to_string(), no_proxy);
    out.insert(
        "LITELLM_LOCAL_MODEL_COST_MAP".to_string(),
        "True".to_string(),
    );
    out
}

fn frame_error(frame: &Map<String, Value>) -> String {
    let err_msg = as_str(as_obj(frame.get("error")).and_then(|o| o.get("message")));
    if !err_msg.is_empty() {
        return err_msg.to_string();
    }
    let err_str = as_str(frame.get("error"));
    if !err_str.is_empty() {
        return err_str.to_string();
    }
    as_str(frame.get("message")).to_string()
}

pub fn extract_agent_message_text(item: &Map<String, Value>) -> String {
    let direct = as_str(item.get("text"));
    if !direct.is_empty() {
        return direct.to_string();
    }
    let Some(content) = item.get("content").and_then(Value::as_array) else {
        return String::new();
    };
    let mut out = String::new();
    for part in content {
        if let Some(t) = part.as_object().and_then(|o| o.get("text")).and_then(Value::as_str) {
            out.push_str(t);
        }
    }
    out
}

pub fn codex_tool_event(
    started: bool,
    item: &Map<String, Value>,
    secrets: &[String],
) -> Option<ModelStreamChunk> {
    let raw_type = as_str(item.get("type"));
    let normalized = match raw_type {
        "commandExecution" => "command_execution",
        "mcpToolCall" => "mcp_tool_call",
        "fileChange" => "file_change",
        other => other,
    };
    if !matches!(normalized, "command_execution" | "mcp_tool_call" | "file_change") {
        return None;
    }

    let id = as_str(item.get("id"));
    let tool = {
        let t = as_str(item.get("tool"));
        if !t.is_empty() {
            t
        } else {
            let n = as_str(item.get("name"));
            if !n.is_empty() { n } else { normalized }
        }
    };

    let raw_command = match item.get("command") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" "),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    let paths: Vec<String> = item
        .get("changes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|c| c.as_object().and_then(|o| o.get("path")).and_then(Value::as_str))
                .filter(|p| !p.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();

    let description = if !raw_command.is_empty() {
        raw_command
    } else {
        let p = as_str(item.get("path"));
        if !p.is_empty() {
            p.to_string()
        } else {
            paths.join(", ")
        }
    };

    let summary_clean = truncate_chars(&redact_text(&strip_vt(&description), secrets), 120);
    let exit_code = item
        .get("exitCode")
        .or_else(|| item.get("exit_code"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let failed = as_str(item.get("status")) == "failed" || exit_code > 0;

    Some(ModelStreamChunk::ToolEvent(ToolEventPayload {
        id: (!id.is_empty()).then(|| id.to_string()),
        tool: tool.to_string(),
        tool_kind: (normalized == "command_execution").then(|| "command_execution".to_string()),
        summary: (!summary_clean.is_empty()).then_some(summary_clean),
        state: if started {
            "running".to_string()
        } else if failed {
            "error".to_string()
        } else {
            "done".to_string()
        },
        detail: None,
        turn_kind: None,
    }))
}

#[derive(Debug, Default)]
struct ReasoningItemParts {
    summary: HashMap<usize, String>,
    content: HashMap<usize, String>,
}

/// Tracks per-item/source/index reasoning chunks for Codex app-server and
/// deduplicates `item/completed(reasoning)` snapshots against already-streamed deltas.
#[derive(Debug, Default)]
pub struct CodexReasoningTracker {
    items: HashMap<String, ReasoningItemParts>,
}

impl CodexReasoningTracker {
    pub fn append(
        &mut self,
        item_id: &str,
        source: &str,
        index: usize,
        text: &str,
    ) -> Vec<ModelStreamChunk> {
        let entry = self.items.entry(item_id.to_string()).or_default();
        let parts = if source == "content" {
            &mut entry.content
        } else {
            &mut entry.summary
        };
        let prev = parts.get(&index).cloned();
        let separator = if source == "summary" && index > 0 && prev.is_none() {
            "\n\n"
        } else {
            ""
        };
        let mut combined = prev.unwrap_or_default();
        combined.push_str(text);
        parts.insert(index, combined);

        if !separator.is_empty() || !text.is_empty() {
            vec![ModelStreamChunk::ThinkingDelta {
                text: format!("{separator}{text}"),
                source: Some(source.to_string()),
            }]
        } else {
            Vec::new()
        }
    }

    pub fn snapshot(&mut self, item: &Map<String, Value>) -> Vec<ModelStreamChunk> {
        let item_id = as_str(item.get("id")).to_string();
        let mut chunks = Vec::new();
        for source in ["summary", "content"] {
            let value = item.get(source).or_else(|| {
                if source == "content" {
                    item.get("text")
                } else {
                    None
                }
            });
            let Some(val) = value else {
                continue;
            };
            let values: Vec<&Value> = match val {
                Value::Array(arr) => arr.iter().collect(),
                other => vec![other],
            };
            for (idx, part) in values.into_iter().enumerate() {
                let text = part
                    .as_str()
                    .or_else(|| part.as_object().and_then(|o| o.get("text")).and_then(Value::as_str))
                    .unwrap_or("");
                if text.is_empty() {
                    continue;
                }
                let previous = self
                    .items
                    .get(&item_id)
                    .and_then(|e| {
                        if source == "content" {
                            e.content.get(&idx)
                        } else {
                            e.summary.get(&idx)
                        }
                    })
                    .cloned()
                    .unwrap_or_default();
                if text.len() > previous.len() && text.starts_with(&previous) {
                    let delta = &text[previous.len()..];
                    chunks.extend(self.append(&item_id, source, idx, delta));
                }
            }
        }
        chunks
    }
}

pub struct ClaudeStreamParser {
    provider: String,
    secrets: Vec<String>,
    partial: String,
    emitted_text: bool,
    emitted_thinking: bool,
    tool_names: HashMap<String, String>,
}

impl ClaudeStreamParser {
    pub fn new(provider: impl Into<String>, secrets: Vec<String>) -> Self {
        Self {
            provider: provider.into(),
            secrets,
            partial: String::new(),
            emitted_text: false,
            emitted_thinking: false,
            tool_names: HashMap::new(),
        }
    }

    fn start_tool(&mut self, entry: Option<&Map<String, Value>>) -> Vec<ModelStreamChunk> {
        let Some(entry) = entry else {
            return Vec::new();
        };
        if as_str(entry.get("type")) != "tool_use" {
            return Vec::new();
        }
        let id = as_str(entry.get("id"));
        let tool = as_str(entry.get("name"));
        if tool.is_empty() || (!id.is_empty() && self.tool_names.contains_key(id)) {
            return Vec::new();
        }
        if !id.is_empty() {
            self.tool_names.insert(id.to_string(), tool.to_string());
        }
        let command = if tool == "Bash" {
            as_str(as_obj(entry.get("input")).and_then(|o| o.get("command")))
        } else {
            ""
        };
        let summary = truncate_chars(&redact_text(&strip_vt(command), &self.secrets), 120);
        vec![ModelStreamChunk::ToolEvent(ToolEventPayload {
            id: (!id.is_empty()).then(|| id.to_string()),
            tool: tool.to_string(),
            tool_kind: (tool == "Bash").then(|| "command_execution".to_string()),
            summary: (!summary.is_empty()).then_some(summary),
            state: "running".to_string(),
            detail: None,
            turn_kind: None,
        })]
    }

    fn emit_delta(&mut self, text: &str) -> Vec<ModelStreamChunk> {
        if text.is_empty() {
            return Vec::new();
        }
        self.emitted_text = true;
        vec![ModelStreamChunk::Delta {
            text: text.to_string(),
        }]
    }

    fn emit_thinking(&mut self, text: &str) -> Vec<ModelStreamChunk> {
        if text.is_empty() {
            return Vec::new();
        }
        self.emitted_thinking = true;
        vec![ModelStreamChunk::ThinkingDelta {
            text: text.to_string(),
            source: None,
        }]
    }

    fn model_meta(&self, model: Option<&Value>) -> Vec<ModelStreamChunk> {
        let m = as_str(model);
        if m.is_empty() {
            Vec::new()
        } else {
            vec![ModelStreamChunk::Meta {
                provider: self.provider.clone(),
                model: m.to_string(),
            }]
        }
    }
}

impl FrameParser for ClaudeStreamParser {
    fn parse(&mut self, frame: &Map<String, Value>) -> Result<Option<ParsedFrame>, String> {
        let ftype = as_str(frame.get("type"));
        if ftype == "system" && as_str(frame.get("subtype")) == "init" {
            return Ok(Some(ParsedFrame {
                chunks: self.model_meta(frame.get("model")),
                completed: false,
            }));
        }

        if ftype == "stream_event" {
            let event = as_obj(frame.get("event"));
            let etype = event.map(|e| as_str(e.get("type"))).unwrap_or("");
            if etype == "message_start" {
                self.partial.clear();
                self.emitted_thinking = false;
            }
            if etype == "content_block_start" {
                let chunks = self.start_tool(event.and_then(|e| as_obj(e.get("content_block"))));
                return Ok(Some(ParsedFrame {
                    chunks,
                    completed: false,
                }));
            }
            if etype != "content_block_delta" {
                return Ok(None);
            }
            let content = event.and_then(|e| as_obj(e.get("delta")));
            let ctype = content.map(|c| as_str(c.get("type"))).unwrap_or("");
            if ctype == "thinking_delta" {
                let t = content.map(|c| as_str(c.get("thinking"))).unwrap_or("");
                return Ok(Some(ParsedFrame {
                    chunks: self.emit_thinking(t),
                    completed: false,
                }));
            }
            if ctype != "text_delta" {
                return Ok(None);
            }
            let text = content.map(|c| as_str(c.get("text"))).unwrap_or("");
            self.partial.push_str(text);
            return Ok(Some(ParsedFrame {
                chunks: self.emit_delta(text),
                completed: false,
            }));
        }

        if ftype == "assistant" {
            let message = as_obj(frame.get("message"));
            let content = message.and_then(|m| m.get("content"));
            let text = match content {
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(|b| {
                        let o = b.as_object()?;
                        (as_str(o.get("type")) == "text").then(|| as_str(o.get("text")))
                    })
                    .collect::<String>(),
                Some(Value::String(s)) => s.clone(),
                _ => String::new(),
            };
            let missing = if let Some(rest) = text.strip_prefix(&self.partial) {
                rest.to_string()
            } else {
                String::new()
            };
            if !text.is_empty() {
                self.partial.clear();
            }

            let thinking = if !self.emitted_thinking {
                match content {
                    Some(Value::Array(arr)) => arr
                        .iter()
                        .filter_map(|b| {
                            let o = b.as_object()?;
                            (as_str(o.get("type")) == "thinking").then(|| as_str(o.get("thinking")))
                        })
                        .collect::<String>(),
                    _ => String::new(),
                }
            } else {
                String::new()
            };

            let mut chunks = Vec::new();
            chunks.extend(self.model_meta(
                message
                    .and_then(|m| m.get("model"))
                    .or_else(|| frame.get("model")),
            ));
            chunks.extend(self.emit_thinking(&thinking));
            chunks.extend(self.emit_delta(&missing));
            if let Some(Value::Array(arr)) = content {
                for block in arr {
                    chunks.extend(self.start_tool(block.as_object()));
                }
            }
            self.emitted_thinking = false;
            return Ok(Some(ParsedFrame {
                chunks,
                completed: false,
            }));
        }

        if ftype == "user" {
            let Some(arr) = as_obj(frame.get("message"))
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            else {
                return Ok(None);
            };
            let mut chunks = Vec::new();
            for block in arr {
                let Some(entry) = block.as_object() else {
                    continue;
                };
                if as_str(entry.get("type")) != "tool_result" {
                    continue;
                }
                let id = as_str(entry.get("tool_use_id"));
                if let Some(tool) = self.tool_names.get(id).cloned() {
                    let is_err = entry.get("is_error").and_then(Value::as_bool) == Some(true);
                    chunks.push(ModelStreamChunk::ToolEvent(ToolEventPayload {
                        id: (!id.is_empty()).then(|| id.to_string()),
                        tool_kind: (tool == "Bash").then(|| "command_execution".to_string()),
                        tool,
                        summary: None,
                        state: if is_err {
                            "error".to_string()
                        } else {
                            "done".to_string()
                        },
                        detail: None,
                        turn_kind: None,
                    }));
                }
            }
            return Ok(Some(ParsedFrame {
                chunks,
                completed: false,
            }));
        }

        if ftype == "result" {
            let text = as_str(frame.get("result"));
            let is_err = frame.get("is_error").and_then(Value::as_bool) == Some(true)
                || as_str(frame.get("subtype")).starts_with("error");
            if is_err {
                let errors = frame
                    .get("errors")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                let msg = if !text.is_empty() {
                    text.to_string()
                } else if !errors.is_empty() {
                    errors
                } else {
                    let fe = frame_error(frame);
                    if fe.is_empty() {
                        "reported a failed result".to_string()
                    } else {
                        fe
                    }
                };
                return Err(msg);
            }
            let chunks = if self.emitted_text {
                Vec::new()
            } else {
                self.emit_delta(text)
            };
            return Ok(Some(ParsedFrame {
                chunks,
                completed: true,
            }));
        }

        if ftype == "error" {
            let fe = frame_error(frame);
            return Err(if fe.is_empty() {
                "reported an error".to_string()
            } else {
                fe
            });
        }

        Ok(None)
    }
}

pub struct AgyStreamParser {
    secrets: Vec<String>,
    emitted_text: bool,
    tool_names: HashMap<String, String>,
}

impl AgyStreamParser {
    pub fn new(secrets: Vec<String>) -> Self {
        Self {
            secrets,
            emitted_text: false,
            tool_names: HashMap::new(),
        }
    }

    fn emit_delta(&mut self, text: &str) -> Vec<ModelStreamChunk> {
        if text.is_empty() {
            return Vec::new();
        }
        self.emitted_text = true;
        vec![ModelStreamChunk::Delta {
            text: text.to_string(),
        }]
    }
}

impl FrameParser for AgyStreamParser {
    fn parse(&mut self, frame: &Map<String, Value>) -> Result<Option<ParsedFrame>, String> {
        let ev = as_str(frame.get("event"));
        if ev == "init" {
            let model = as_str(as_obj(frame.get("init")).and_then(|o| o.get("model")));
            let chunks = if model.is_empty() {
                Vec::new()
            } else {
                vec![ModelStreamChunk::Meta {
                    provider: "agy".to_string(),
                    model: model.to_string(),
                }]
            };
            return Ok(Some(ParsedFrame {
                chunks,
                completed: false,
            }));
        }

        if ev == "step_update" {
            let Some(step) = as_obj(frame.get("step_update")) else {
                return Ok(None);
            };
            let step_type = as_str(step.get("step_type"));
            let text = as_str(step.get("text_delta"));
            let thinking = {
                let explicit = as_str(step.get("thinking_delta"));
                if !explicit.is_empty() {
                    explicit
                } else if matches!(step_type, "thinking" | "thought") {
                    text
                } else {
                    ""
                }
            };

            let mut chunks = Vec::new();
            if !thinking.is_empty() {
                chunks.push(ModelStreamChunk::ThinkingDelta {
                    text: thinking.to_string(),
                    source: None,
                });
            }

            if matches!(step_type, "tool_call" | "tool_result") {
                let id = ["tool_call_id", "tool_use_id", "id", "step_id"]
                    .iter()
                    .map(|k| as_str(step.get(*k)))
                    .find(|s| !s.is_empty())
                    .unwrap_or("");
                let tool = ["tool_name", "name", "tool"]
                    .iter()
                    .map(|k| as_str(step.get(*k)))
                    .find(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .or_else(|| self.tool_names.get(id).cloned())
                    .unwrap_or_default();

                if !id.is_empty() && !tool.is_empty() && step_type == "tool_call" {
                    self.tool_names.insert(id.to_string(), tool.clone());
                }
                if step_type == "tool_result" && !id.is_empty() {
                    self.tool_names.remove(id);
                }

                let input = as_obj(step.get("input"))
                    .or_else(|| as_obj(step.get("args")))
                    .or_else(|| as_obj(step.get("parameters")));
                let command = if tool == "run_command" {
                    let from_in = input.map(|o| as_str(o.get("command"))).unwrap_or("");
                    if !from_in.is_empty() {
                        from_in
                    } else {
                        as_str(step.get("command"))
                    }
                } else {
                    ""
                };
                let summary = truncate_chars(&redact_text(&strip_vt(command), &self.secrets), 120);
                let failed = step.get("is_error").and_then(Value::as_bool) == Some(true)
                    || matches!(as_str(step.get("status")), "ERROR" | "failed")
                    || !as_str(step.get("error")).is_empty();

                if !tool.is_empty() {
                    chunks.push(ModelStreamChunk::ToolEvent(ToolEventPayload {
                        id: (!id.is_empty()).then(|| id.to_string()),
                        tool_kind: (tool == "run_command")
                            .then(|| "command_execution".to_string()),
                        tool,
                        summary: (!summary.is_empty()).then_some(summary),
                        state: if step_type == "tool_call" {
                            "running".to_string()
                        } else if failed {
                            "error".to_string()
                        } else {
                            "done".to_string()
                        },
                        detail: None,
                        turn_kind: None,
                    }));
                }
            }

            if step_type == "agent_response" || step_type.is_empty() {
                chunks.extend(self.emit_delta(text));
            }

            return Ok(Some(ParsedFrame {
                chunks,
                completed: false,
            }));
        }

        if ev == "result" {
            let Some(result) = as_obj(frame.get("result")) else {
                return Ok(None);
            };
            let error = as_str(result.get("error"));
            if as_str(result.get("status")) == "ERROR" || !error.is_empty() {
                return Err(if error.is_empty() {
                    "reported a failed result".to_string()
                } else {
                    error.to_string()
                });
            }
            let chunks = if self.emitted_text {
                Vec::new()
            } else {
                self.emit_delta(as_str(result.get("response")))
            };
            return Ok(Some(ParsedFrame {
                chunks,
                completed: true,
            }));
        }

        Ok(None)
    }
}

fn dedup_text(emitted: &str, incoming: &str, is_delta: bool) -> (String, String) {
    if incoming.is_empty() {
        return (emitted.to_string(), String::new());
    }
    if is_delta {
        return (format!("{emitted}{incoming}"), incoming.to_string());
    }
    if !emitted.is_empty()
        && let Some(rest) = incoming.strip_prefix(emitted)
    {
        return (incoming.to_string(), rest.to_string());
    }
    if !emitted.is_empty() && (incoming == emitted || emitted.ends_with(incoming)) {
        return (emitted.to_string(), String::new());
    }
    (format!("{emitted}{incoming}"), incoming.to_string())
}

fn clean_snippet(value: Option<&Value>, max_chars: usize, secrets: &[String]) -> String {
    let raw = match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
    };
    truncate_chars(redact_text(&strip_vt(&raw), secrets).trim(), max_chars)
}

pub struct GeminiStreamParser {
    secrets: Vec<String>,
    emitted_text: String,
    emitted_thinking: String,
    active_tools: HashMap<String, String>,
}

impl GeminiStreamParser {
    pub fn new(secrets: Vec<String>) -> Self {
        Self {
            secrets,
            emitted_text: String::new(),
            emitted_thinking: String::new(),
            active_tools: HashMap::new(),
        }
    }
}

impl FrameParser for GeminiStreamParser {
    fn parse(&mut self, frame: &Map<String, Value>) -> Result<Option<ParsedFrame>, String> {
        let ftype = as_str(frame.get("type"));
        if ftype == "init" {
            let model = as_str(frame.get("model"));
            if model.is_empty() {
                return Ok(None);
            }
            return Ok(Some(ParsedFrame {
                chunks: vec![ModelStreamChunk::Meta {
                    provider: "gemini".to_string(),
                    model: model.to_string(),
                }],
                completed: false,
            }));
        }

        if ftype == "message" {
            if as_str(frame.get("role")) != "assistant" {
                return Ok(None);
            }
            let is_delta = frame.get("delta").and_then(Value::as_bool) == Some(true);
            if let Some(s) = frame.get("content").and_then(Value::as_str) {
                let (next, diff) = dedup_text(&self.emitted_text, s, is_delta);
                self.emitted_text = next;
                if diff.is_empty() {
                    return Ok(None);
                }
                return Ok(Some(ParsedFrame {
                    chunks: vec![ModelStreamChunk::Delta { text: diff }],
                    completed: false,
                }));
            }
            let Some(arr) = frame.get("content").and_then(Value::as_array) else {
                return Ok(None);
            };
            let mut chunks = Vec::new();
            for raw_block in arr {
                let Some(block) = raw_block.as_object() else {
                    continue;
                };
                let btype = as_str(block.get("type")).to_ascii_lowercase();
                let block_delta = is_delta || block.get("delta").and_then(Value::as_bool) == Some(true);
                let is_thought = matches!(btype.as_str(), "thought" | "thinking")
                    || block.get("thought").and_then(Value::as_bool) == Some(true);
                if is_thought {
                    let text = {
                        let a = as_str(block.get("text"));
                        if !a.is_empty() {
                            a
                        } else {
                            let b = as_str(block.get("thinking"));
                            if !b.is_empty() {
                                b
                            } else {
                                as_str(block.get("thought"))
                            }
                        }
                    };
                    let (next, diff) = dedup_text(&self.emitted_thinking, text, block_delta);
                    self.emitted_thinking = next;
                    if !diff.is_empty() {
                        chunks.push(ModelStreamChunk::ThinkingDelta {
                            text: diff,
                            source: None,
                        });
                    }
                } else if btype == "text"
                    || (btype.is_empty() && block.get("text").and_then(Value::as_str).is_some())
                {
                    let (next, diff) =
                        dedup_text(&self.emitted_text, as_str(block.get("text")), block_delta);
                    self.emitted_text = next;
                    if !diff.is_empty() {
                        chunks.push(ModelStreamChunk::Delta { text: diff });
                    }
                }
            }
            if chunks.is_empty() {
                return Ok(None);
            }
            return Ok(Some(ParsedFrame {
                chunks,
                completed: false,
            }));
        }

        if ftype == "tool_use" {
            let id = {
                let a = as_str(frame.get("tool_id"));
                if !a.is_empty() { a } else { as_str(frame.get("id")) }
            };
            let tool = {
                let a = as_str(frame.get("tool_name"));
                if !a.is_empty() {
                    a
                } else {
                    let b = as_str(frame.get("name"));
                    if !b.is_empty() { b } else { "tool" }
                }
            };
            if !id.is_empty() {
                self.active_tools.insert(id.to_string(), tool.to_string());
            }
            let summary = clean_snippet(
                frame
                    .get("parameters")
                    .or_else(|| frame.get("input"))
                    .or_else(|| frame.get("args")),
                120,
                &self.secrets,
            );
            return Ok(Some(ParsedFrame {
                chunks: vec![ModelStreamChunk::ToolEvent(ToolEventPayload {
                    id: (!id.is_empty()).then(|| id.to_string()),
                    tool_kind: (tool == "run_shell_command")
                        .then(|| "command_execution".to_string()),
                    tool: tool.to_string(),
                    summary: (!summary.is_empty()).then_some(summary),
                    state: "running".to_string(),
                    detail: None,
                    turn_kind: None,
                })],
                completed: false,
            }));
        }

        if ftype == "tool_result" {
            let id = {
                let a = as_str(frame.get("tool_id"));
                if !a.is_empty() { a } else { as_str(frame.get("id")) }
            };
            let tool = {
                let a = as_str(frame.get("tool_name"));
                if !a.is_empty() {
                    a.to_string()
                } else {
                    let b = as_str(frame.get("name"));
                    if !b.is_empty() {
                        b.to_string()
                    } else {
                        self.active_tools
                            .get(id)
                            .cloned()
                            .unwrap_or_else(|| "tool".to_string())
                    }
                }
            };
            if !id.is_empty() {
                self.active_tools.remove(id);
            }
            let is_err = as_str(frame.get("status")).eq_ignore_ascii_case("error")
                || frame.get("is_error").and_then(Value::as_bool) == Some(true)
                || frame.get("error").is_some_and(|v| !v.is_null());
            let detail = clean_snippet(
                as_obj(frame.get("error"))
                    .and_then(|o| o.get("message"))
                    .or_else(|| frame.get("error"))
                    .or_else(|| frame.get("output"))
                    .or_else(|| frame.get("result")),
                240,
                &self.secrets,
            );
            return Ok(Some(ParsedFrame {
                chunks: vec![ModelStreamChunk::ToolEvent(ToolEventPayload {
                    id: (!id.is_empty()).then(|| id.to_string()),
                    tool_kind: (tool == "run_shell_command")
                        .then(|| "command_execution".to_string()),
                    tool,
                    summary: None,
                    state: if is_err {
                        "error".to_string()
                    } else {
                        "done".to_string()
                    },
                    detail: (!detail.is_empty()).then_some(detail),
                    turn_kind: None,
                })],
                completed: false,
            }));
        }

        if ftype == "result" {
            let is_err = as_str(frame.get("status")).eq_ignore_ascii_case("error")
                || frame.get("is_error").and_then(Value::as_bool) == Some(true)
                || frame.get("error").is_some_and(|v| !v.is_null());
            if is_err {
                let fe = frame_error(frame);
                return Err(if fe.is_empty() {
                    "reported a failed result".to_string()
                } else {
                    fe
                });
            }
            let fallback = as_str(frame.get("response"));
            let chunks = if self.emitted_text.is_empty() && !fallback.is_empty() {
                self.emitted_text = fallback.to_string();
                vec![ModelStreamChunk::Delta {
                    text: fallback.to_string(),
                }]
            } else {
                Vec::new()
            };
            return Ok(Some(ParsedFrame {
                chunks,
                completed: true,
            }));
        }

        if ftype == "error" {
            let fe = frame_error(frame);
            return Err(if fe.is_empty() {
                "reported an error".to_string()
            } else {
                fe
            });
        }

        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_reasoning_deduplicates_completed_snapshot_and_separates_summaries() {
        let mut tracker = CodexReasoningTracker::default();
        let c1 = tracker.append("r1", "summary", 0, "Checking repo ");
        assert_eq!(c1.len(), 1);
        let c2 = tracker.append("r1", "summary", 0, "status");
        assert_eq!(c2.len(), 1);
        let c3 = tracker.append("r1", "summary", 1, "Reading config");
        assert_eq!(
            c3,
            vec![ModelStreamChunk::ThinkingDelta {
                text: "\n\nReading config".to_string(),
                source: Some("summary".to_string()),
            }]
        );

        // Snapshot repeats index 0 and extends index 1.
        let item = json!({
            "id": "r1",
            "type": "reasoning",
            "summary": ["Checking repo status", "Reading config file"],
            "content": ["detailed thoughts"]
        });
        let snap = tracker.snapshot(item.as_object().unwrap());
        assert_eq!(
            snap,
            vec![
                ModelStreamChunk::ThinkingDelta {
                    text: " file".to_string(),
                    source: Some("summary".to_string()),
                },
                ModelStreamChunk::ThinkingDelta {
                    text: "detailed thoughts".to_string(),
                    source: Some("content".to_string()),
                },
            ]
        );
    }

    #[test]
    fn tool_kind_command_execution_across_all_providers() {
        let codex_item = json!({
            "id": "cmd_1",
            "type": "commandExecution",
            "command": ["git", "status"],
            "status": "in_progress"
        });
        let ev = codex_tool_event(true, codex_item.as_object().unwrap(), &[]).unwrap();
        match ev {
            ModelStreamChunk::ToolEvent(p) => {
                assert_eq!(p.tool_kind.as_deref(), Some("command_execution"));
                assert_eq!(p.state, "running");
                assert_eq!(p.summary.as_deref(), Some("git status"));
            }
            _ => panic!("expected tool event"),
        }

        let mut claude = ClaudeStreamParser::new("claude", vec![]);
        let frame = json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_start",
                "content_block": {
                    "type": "tool_use",
                    "id": "tu_1",
                    "name": "Bash",
                    "input": { "command": "ls -la" }
                }
            }
        });
        let parsed = claude.parse(frame.as_object().unwrap()).unwrap().unwrap();
        assert!(matches!(
            &parsed.chunks[0],
            ModelStreamChunk::ToolEvent(p) if p.tool_kind.as_deref() == Some("command_execution")
        ));

        let mut agy = AgyStreamParser::new(vec![]);
        let agy_frame = json!({
            "event": "step_update",
            "step_update": {
                "step_type": "tool_call",
                "tool_call_id": "tc_1",
                "tool_name": "run_command",
                "input": { "command": "cargo test" }
            }
        });
        let parsed_agy = agy.parse(agy_frame.as_object().unwrap()).unwrap().unwrap();
        assert!(matches!(
            &parsed_agy.chunks[0],
            ModelStreamChunk::ToolEvent(p) if p.tool_kind.as_deref() == Some("command_execution")
        ));

        let mut gemini = GeminiStreamParser::new(vec![]);
        let gem_frame = json!({
            "type": "tool_use",
            "tool_id": "g_1",
            "tool_name": "run_shell_command",
            "parameters": { "command": "pwd" }
        });
        let parsed_gem = gemini
            .parse(gem_frame.as_object().unwrap())
            .unwrap()
            .unwrap();
        assert!(matches!(
            &parsed_gem.chunks[0],
            ModelStreamChunk::ToolEvent(p) if p.tool_kind.as_deref() == Some("command_execution")
        ));
    }

    #[test]
    fn claude_stream_args_handles_all_four_mcp_and_extra_allowed_tools_quadrants() {
        let dir = std::env::temp_dir().join(format!("herdr-adapters-q-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mcp_existing = dir.join(".mcp.json");
        std::fs::write(&mcp_existing, r#"{"mcpServers":{}}"#).unwrap();
        let mcp_missing = dir.join("missing.mcp.json");

        // Quadrant 1: no MCP (None or missing file) && extra empty -> --tools "" only.
        for path in [None, Some(mcp_missing.as_path())] {
            let args = claude_stream_args(
                "claude",
                "sonnet",
                "PREFIX",
                "",
                true,
                path,
                &[],
                &[],
                PermissionMode::None,
            );
            let idx = args.iter().position(|a| a == "--tools").expect("--tools missing");
            assert_eq!(args[idx + 1], "");
            assert_eq!(args[idx + 2], "--no-session-persistence");
            assert!(!args.iter().any(|a| a == "--mcp-config"));
            assert!(!args.iter().any(|a| a == "--allowedTools"));
        }

        // Quadrant 2: existing MCP && extra empty -> --mcp-config + default allowedTools, no --tools.
        let q2 = claude_stream_args(
            "claude",
            "sonnet",
            "PREFIX",
            "",
            true,
            Some(mcp_existing.as_path()),
            &[],
            &[],
            PermissionMode::None,
        );
        let mcp_idx = q2.iter().position(|a| a == "--mcp-config").unwrap();
        assert_eq!(q2[mcp_idx + 1], mcp_existing.display().to_string());
        assert_eq!(q2[mcp_idx + 2], "--allowedTools");
        assert_eq!(q2[mcp_idx + 3], "Read,Glob,Grep,mcp__herdr-bot__*");
        assert_eq!(q2[mcp_idx + 4], "--no-session-persistence");
        assert!(!q2.iter().any(|a| a == "--tools"));

        // Quadrant 3: existing MCP && extra non-empty -> dedup merged allowedTools, no --tools.
        let extra_q3 = vec![
            "Read".to_string(),
            "Bash(km --version)".to_string(),
            "Bash(km get *)".to_string(),
            "Bash(km --version)".to_string(),
        ];
        let q3 = claude_stream_args(
            "claude",
            "sonnet",
            "PREFIX",
            "high",
            true,
            Some(mcp_existing.as_path()),
            &extra_q3,
            &[],
            PermissionMode::None,
        );
        let mcp_idx = q3.iter().position(|a| a == "--mcp-config").unwrap();
        assert_eq!(q3[mcp_idx + 2], "--allowedTools");
        assert_eq!(
            q3[mcp_idx + 3],
            "Read,Glob,Grep,mcp__herdr-bot__*,Bash(km --version),Bash(km get *)"
        );
        assert_eq!(q3[mcp_idx + 4], "--no-session-persistence");
        assert_eq!(q3.iter().filter(|a| a.as_str() == "--allowedTools").count(), 1);
        assert!(!q3.iter().any(|a| a == "--tools"));

        // Quadrant 4a: no MCP && extra with built-in + mcp__* -> --tools <builtins> + --allowedTools <extra>.
        let extra_q4a = vec![
            "Bash(km --version)".to_string(),
            "Bash(km get *)".to_string(),
            "Bash(km --version)".to_string(),
            "WebFetch(domain:example.com)".to_string(),
            "mcp__custom__*".to_string(),
        ];
        let q4a = claude_stream_args(
            "claude",
            "sonnet",
            "PREFIX",
            "",
            false,
            Some(mcp_missing.as_path()),
            &extra_q4a,
            &[],
            PermissionMode::None,
        );
        let tools_idx = q4a.iter().position(|a| a == "--tools").unwrap();
        assert_eq!(q4a[tools_idx + 1], "Bash,WebFetch");
        assert_eq!(q4a[tools_idx + 2], "--allowedTools");
        assert_eq!(
            q4a[tools_idx + 3],
            "Bash(km --version),Bash(km get *),WebFetch(domain:example.com),mcp__custom__*"
        );
        assert_eq!(q4a[tools_idx + 4], "--no-session-persistence");
        assert_eq!(q4a.iter().filter(|a| a.as_str() == "--allowedTools").count(), 1);
        assert!(!q4a.iter().any(|a| a == "--mcp-config"));

        // Quadrant 4b: no MCP && extra contains ONLY mcp__* -> --tools "" + --allowedTools <extra>.
        let extra_q4b = vec!["mcp__custom__*".to_string(), "mcp__other__read".to_string()];
        let q4b = claude_stream_args(
            "claude",
            "",
            "PREFIX",
            "",
            false,
            None,
            &extra_q4b,
            &[],
            PermissionMode::None,
        );
        let tools_idx = q4b.iter().position(|a| a == "--tools").unwrap();
        assert_eq!(q4b[tools_idx + 1], "");
        assert_eq!(q4b[tools_idx + 2], "--allowedTools");
        assert_eq!(q4b[tools_idx + 3], "mcp__custom__*,mcp__other__read");
        assert_eq!(q4b[tools_idx + 4], "--no-session-persistence");
        assert!(!q4b.iter().any(|a| a == "--mcp-config"));

        // Ask mode: uses --permission-prompts host --permission-prompt-tool stdio and omits --tools without MCP.
        let ask_no_mcp = claude_stream_args(
            "claude",
            "sonnet",
            "PREFIX",
            "",
            true,
            None,
            &[],
            &[],
            PermissionMode::Ask,
        );
        let pp_idx = ask_no_mcp.iter().position(|a| a == "--permission-prompts").unwrap();
        assert_eq!(ask_no_mcp[pp_idx + 1], "host");
        assert_eq!(ask_no_mcp[pp_idx + 2], "--permission-prompt-tool");
        assert_eq!(ask_no_mcp[pp_idx + 3], "stdio");
        assert!(!ask_no_mcp.iter().any(|a| a == "--tools"));
        assert!(!ask_no_mcp.iter().any(|a| a == "--allowedTools"));

        let ask_no_mcp_extra = claude_stream_args(
            "claude",
            "sonnet",
            "PREFIX",
            "",
            true,
            None,
            &["WebSearch".to_string()],
            &[],
            PermissionMode::Ask,
        );
        assert!(!ask_no_mcp_extra.iter().any(|a| a == "--tools"));
        let at_idx = ask_no_mcp_extra.iter().position(|a| a == "--allowedTools").unwrap();
        assert_eq!(ask_no_mcp_extra[at_idx + 1], "WebSearch");

        let ask_mcp = claude_stream_args(
            "claude",
            "sonnet",
            "PREFIX",
            "",
            true,
            Some(mcp_existing.as_path()),
            &["WebSearch".to_string()],
            &[],
            PermissionMode::Ask,
        );
        assert!(!ask_mcp.iter().any(|a| a == "--tools"));
        let mcp_idx = ask_mcp.iter().position(|a| a == "--mcp-config").unwrap();
        assert_eq!(
            ask_mcp[mcp_idx + 3],
            "Read,Glob,Grep,mcp__herdr-bot__*,WebSearch"
        );

        // Auto mode: adds --permission-mode auto alongside host/stdio and omits --tools without MCP.
        let auto_no_mcp = claude_stream_args(
            "claude-carbon",
            "opus",
            "PREFIX",
            "",
            true,
            None,
            &["WebSearch".to_string()],
            &[],
            PermissionMode::Auto,
        );
        let auto_pp = auto_no_mcp.iter().position(|a| a == "--permission-prompts").unwrap();
        assert_eq!(auto_no_mcp[auto_pp + 1], "host");
        assert_eq!(auto_no_mcp[auto_pp + 2], "--permission-mode");
        assert_eq!(auto_no_mcp[auto_pp + 3], "auto");
        assert_eq!(auto_no_mcp[auto_pp + 4], "--permission-prompt-tool");
        assert_eq!(auto_no_mcp[auto_pp + 5], "stdio");
        assert!(!auto_no_mcp.iter().any(|a| a == "--tools"));
        let auto_at = auto_no_mcp.iter().position(|a| a == "--allowedTools").unwrap();
        assert_eq!(auto_no_mcp[auto_at + 1], "WebSearch");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_control_request_and_encodes_control_responses() {
        let frame = serde_json::json!({
            "type": "control_request",
            "request_id": "req-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "display_name": "Bash",
                "input": { "command": "curl -sI https://example.com" },
                "description": "Fetch headers",
                "decision_reason": "Requires approval",
                "tool_use_id": "tu-1"
            }
        });
        let req = parse_control_request(frame.as_object().unwrap()).unwrap();
        assert_eq!(req.request_id, "req-1");
        assert_eq!(req.tool_name, "Bash");
        assert_eq!(req.description.as_deref(), Some("Fetch headers"));
        assert_eq!(req.decision_reason.as_deref(), Some("Requires approval"));
        assert_eq!(req.tool_use_id.as_deref(), Some("tu-1"));

        let allow: Value =
            serde_json::from_str(&control_response_allow("req-1", &req.input)).unwrap();
        assert_eq!(allow["response"]["response"]["behavior"], "allow");
        assert_eq!(
            allow["response"]["response"]["updatedInput"]["command"],
            "curl -sI https://example.com"
        );

        let deny: Value = serde_json::from_str(&control_response_deny("req-1", "no")).unwrap();
        assert_eq!(deny["response"]["response"]["behavior"], "deny");
        assert_eq!(deny["response"]["response"]["message"], "no");
    }
}
