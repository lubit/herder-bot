use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EndpointFile {
    pub port: u16,
    pub token: String,
    pub pid: u32,
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub generation: Option<u64>,
    #[serde(default)]
    pub channel: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelSelection {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
}

impl ModelSelection {
    pub fn engine_label(&self) -> String {
        let mut parts = Vec::new();
        if !self.provider.is_empty() {
            parts.push(self.provider.as_str());
        }
        if !self.model.is_empty() {
            parts.push(self.model.as_str());
        }
        if !self.effort.is_empty() {
            parts.push(self.effort.as_str());
        }
        if parts.is_empty() {
            "auto".to_string()
        } else {
            parts.join(" · ")
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectiveEffort {
    #[serde(default)]
    pub requested: String,
    #[serde(default)]
    pub applied: String,
    #[serde(default)]
    pub supported: bool,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelCatalogProvider {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub installed: bool,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub supported_efforts: Vec<String>,
    #[serde(default)]
    pub launch_source: Option<String>,
    #[serde(default)]
    pub display_target: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HerdrExternalAgent {
    pub key: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub installed: bool,
    #[serde(default)]
    pub run: Vec<String>,
    #[serde(default)]
    pub source: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelCatalog {
    #[serde(default)]
    pub active: ModelSelection,
    #[serde(default)]
    pub effective_effort: Option<EffectiveEffort>,
    #[serde(default)]
    pub providers: Vec<ModelCatalogProvider>,
    #[serde(default)]
    pub herdr_unintegrated: Vec<HerdrExternalAgent>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelSelectionPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelectModelRequest {
    pub patch: ModelSelectionPatch,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_chat_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelectModelResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub bot_id: Option<String>,
    #[serde(default)]
    pub active: Option<ModelSelection>,
    #[serde(default)]
    pub effective_effort: Option<EffectiveEffort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendChatRequest {
    pub chat_id: String,
    pub client_msg_id: String,
    pub text: String,
    pub channel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextRefKind {
    Space,
    Agent,
    Repo,
    Terminal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextRef {
    pub kind: ContextRefKind,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

/// Message fields shared by HTTP and WebSocket chat submission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub client_msg_id: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_space_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_repo: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub context_refs: Vec<ContextRef>,
    #[serde(flatten)]
    pub model_selection: ModelSelectionPatch,
}

/// Full daemon input. The TUI's smaller SendChatRequest serializes to this wire shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendChatInput {
    #[serde(default = "default_chat_id")]
    pub chat_id: String,
    #[serde(default = "default_channel")]
    pub channel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_thread_id: Option<String>,
    #[serde(flatten)]
    pub message: ChatMessage,
}

fn default_chat_id() -> String {
    "default".to_string()
}

fn default_channel() -> String {
    "herdr_local".to_string()
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendChatResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub duplicate: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CancelChatRequest {
    pub chat_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CancelChatResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub cancelled: bool,
    #[serde(default)]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceRange {
    pub start: u64,
    pub end: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CorrectionRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub quoted_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_range: Option<SourceRange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CorrectionRecord {
    pub correction_id: String,
    pub chat_id: String,
    pub turn_id: Option<String>,
    pub message_id: Option<String>,
    pub quoted_text: String,
    pub note: Option<String>,
    pub repo_slug: Option<String>,
    pub created_at: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatEventRecord {
    pub seq: u64,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    pub kind: String,
    #[serde(default)]
    pub payload: Value,
    #[serde(default)]
    pub created_at: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EventsPage {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub events: Vec<ChatEventRecord>,
    #[serde(default)]
    pub last_seq: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnStatusPayload {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub recalled_count: Option<u64>,
    #[serde(default)]
    pub thinking_ms: Option<u64>,
    #[serde(default)]
    pub session_state: Option<String>,
    #[serde(default)]
    pub session_reused: Option<bool>,
    #[serde(default)]
    pub session_reason: Option<String>,
    #[serde(default)]
    pub turn_kind: Option<String>,
}

impl TurnStatusPayload {
    /// True only when the backend explicitly indicates cold startup / restarting,
    /// or for legacy servers (no session_state/session_reused) on the initial cold turn.
    pub fn is_connecting(&self, has_established_session: bool) -> bool {
        if self.session_reused == Some(true) {
            return false;
        }
        if let Some(state) = self.session_state.as_deref() {
            return matches!(state, "cold_start" | "restarting");
        }
        self.phase == "starting" && !has_established_session
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolEventPayload {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub tool: String,
    #[serde(default)]
    pub tool_kind: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub turn_kind: Option<String>,
}

impl ToolEventPayload {
    /// Command execution tools (across Codex/Claude/Agy/Gemini) live in the
    /// ephemeral live region and are cleared as soon as the assistant replies.
    pub fn is_ephemeral_command(&self) -> bool {
        if self.tool_kind.as_deref() == Some("command_execution") {
            return true;
        }
        matches!(
            self.tool.trim(),
            "command_execution" | "Bash" | "run_command" | "run_shell_command"
        )
    }

    pub fn display_tool_name(&self) -> &str {
        let trimmed = self.tool.trim();
        if trimmed.is_empty() { "tool" } else { trimmed }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThinkingDeltaPayload {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub index: Option<u64>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub turn_kind: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeltaPayload {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub index: Option<u64>,
    #[serde(default)]
    pub turn_kind: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnDonePayload {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub reply_md: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub thinking_ms: Option<u64>,
    #[serde(default)]
    pub recalled_count: Option<u64>,
    #[serde(default)]
    pub turn_kind: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatTurnRecord {
    pub turn_id: String,
    #[serde(default)]
    pub chat_id: String,
    // Stored for idempotency, but omitted from the /v1/chat/turns wire format.
    #[serde(default, skip_serializing)]
    pub client_msg_id: Option<String>,
    #[serde(default = "default_turn_kind")]
    pub turn_kind: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub user_text: String,
    #[serde(default)]
    pub reply_md: Option<String>,
    #[serde(default)]
    pub started_at: Option<u64>,
    #[serde(default)]
    pub completed_at: Option<u64>,
}

fn default_turn_kind() -> String {
    "user".to_string()
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatTurnsResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default = "default_bot_id")]
    pub bot_id: String,
    #[serde(default)]
    pub last_seq: u64,
    #[serde(default)]
    pub turns: Vec<ChatTurnRecord>,
}

fn default_bot_id() -> String {
    "main".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatEnsureRequest {
    pub chat_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_repo: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatEnsureResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default = "default_bot_id")]
    pub bot_id: String,
    #[serde(default)]
    pub last_seq: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatClearRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatClearResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub context_epoch: i64,
    #[serde(default)]
    pub frozen_memory_epoch: i64,
    #[serde(default)]
    pub cleared_after_rowid: i64,
    #[serde(default)]
    pub last_seq: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatThreadSummary {
    pub chat_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub scope_repo: Option<String>,
    #[serde(default)]
    pub is_home: bool,
    #[serde(default)]
    pub context_epoch: i64,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub archived_at: Option<u64>,
    #[serde(default)]
    pub last_turn_preview: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatThreadsResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default = "default_bot_id")]
    pub bot_id: String,
    #[serde(default)]
    pub threads: Vec<ChatThreadSummary>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecallPitfall {
    #[serde(default)]
    pub episode_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub verified_level: String,
    #[serde(default)]
    pub pitfalls_md: Option<String>,
    #[serde(default)]
    pub summary_md: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecallEpisode {
    #[serde(default)]
    pub episode_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub verified_level: String,
    #[serde(default)]
    pub summary_md: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryRecallResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub repo_slug: String,
    #[serde(default)]
    pub pitfalls: Vec<RecallPitfall>,
    #[serde(default)]
    pub user_corrections: Vec<String>,
    #[serde(default)]
    pub episodes: Vec<RecallEpisode>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerDispatchRequest {
    #[serde(default = "default_chat_id")]
    pub chat_id: String,
    pub repo_path: String,
    pub task_spec: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerDispatchResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub work_id: String,
    #[serde(default)]
    pub terminal_id: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub worktree_path: String,
}

fn default_json_object() -> Value {
    Value::Object(serde_json::Map::new())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrcaBoardItem {
    #[serde(default)]
    pub item_id: String,
    #[serde(default)]
    pub short_id: String,
    #[serde(default)]
    pub version: u64,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub terminal_id: Option<String>,
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default = "default_json_object")]
    pub payload: Value,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

impl Default for OrcaBoardItem {
    fn default() -> Self {
        Self {
            item_id: String::new(),
            short_id: String::new(),
            version: 0,
            kind: String::new(),
            status: String::new(),
            title: String::new(),
            terminal_id: None,
            chat_id: None,
            payload: default_json_object(),
            created_at: 0,
            updated_at: 0,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct OrcaBoardLanes {
    #[serde(default)]
    pub needs_you: Vec<OrcaBoardItem>,
    #[serde(default)]
    pub in_progress: Vec<OrcaBoardItem>,
    #[serde(default)]
    pub planned: Vec<OrcaBoardItem>,
    #[serde(default)]
    pub closed: Vec<OrcaBoardItem>,
    #[serde(default)]
    pub remaining_closed: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardWorker {
    #[serde(default)]
    pub work_id: String,
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub terminal_id: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub repo_path: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub close_status: Option<String>,
    #[serde(default)]
    pub human_kept: u8,
    #[serde(default)]
    pub created_at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardThreadSummary {
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub channel: String,
    #[serde(default)]
    pub scope_repo: Option<String>,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub last_turn_status: Option<String>,
    #[serde(default)]
    pub terminal_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub term_status: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotHomeChat {
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub last_turn_status: Option<String>,
    #[serde(default)]
    pub terminal_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub term_status: Option<String>,
    #[serde(default)]
    pub workers: Vec<BoardWorker>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardBotEntry {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub needs_you_count: usize,
    #[serde(default)]
    pub working_count: usize,
    #[serde(default)]
    pub badge_count: usize,
    #[serde(default)]
    pub summary_line: String,
    #[serde(default)]
    pub home_chat: BotHomeChat,
    #[serde(default)]
    pub threads: Vec<BoardThreadSummary>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardSkillEntry {
    #[serde(default)]
    pub skill_slug: String,
    #[serde(default)]
    pub version: u64,
    #[serde(default)]
    pub artifact_kind: String,
    #[serde(default)]
    pub repo_scope: String,
    #[serde(default)]
    pub status: String,
    #[serde(default = "default_skill_level")]
    pub level: u64,
    #[serde(default)]
    pub total_runs: u64,
    #[serde(default)]
    pub consecutive_clean_passes: u64,
    #[serde(default)]
    pub created_at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardFilePreview {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub exists: bool,
    #[serde(default)]
    pub preview: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardFiles {
    #[serde(default)]
    pub soul: BoardFilePreview,
    #[serde(default)]
    pub memory: BoardFilePreview,
    #[serde(default)]
    pub user: BoardFilePreview,
}

fn default_skill_level() -> u64 {
    1
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EpisodesSummary {
    #[serde(default)]
    pub total: usize,
    #[serde(default)]
    pub verified: usize,
    #[serde(default)]
    pub pitfall: usize,
    #[serde(default)]
    pub unverified: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct BlockerCount {
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryEvolutionStats {
    pub category: String,
    pub total_runs: usize,
    pub independent_completion_rate: f64,
    pub avg_human_interventions: f64,
    pub first_pass_acceptance_rate: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EvolutionStatsReport {
    #[serde(default, rename = "totalRuns")]
    pub total_runs: usize,
    #[serde(default, rename = "independentCompletionRate")]
    pub independent_completion_rate: f64,
    #[serde(default, rename = "avgHumanInterventions")]
    pub avg_human_interventions: f64,
    #[serde(default, rename = "firstPassAcceptanceRate")]
    pub first_pass_acceptance_rate: f64,
    #[serde(default, rename = "topBlockers")]
    pub top_blockers: Vec<BlockerCount>,
    #[serde(default, rename = "byCategory")]
    pub by_category: Vec<CategoryEvolutionStats>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct StatsResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub stats: EvolutionStatsReport,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SummaryPendingItem {
    pub item_id: String,
    pub kind: String,
    pub status: String,
    pub title: String,
    pub payload: Value,
    pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SummaryEpisodeDigest {
    pub episode_id: String,
    pub repo_slug: Option<String>,
    pub title: String,
    pub verified_level: String,
    pub summary_md: String,
    pub pitfalls_md: Option<String>,
    pub created_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SummaryChatDigest {
    pub chat_id: String,
    pub channel: String,
    pub scope_repo: Option<String>,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SummaryResponse {
    pub ok: bool,
    pub episodes_count: usize,
    pub active_skills_count: usize,
    pub pending_items: Vec<SummaryPendingItem>,
    pub recent_episodes: Vec<SummaryEpisodeDigest>,
    pub recent_chats: Vec<SummaryChatDigest>,
    pub stats: EvolutionStatsReport,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct OrcaBoardResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub model_config: Option<ModelCatalog>,
    #[serde(default)]
    pub bots: Vec<BoardBotEntry>,
    #[serde(default)]
    pub board: OrcaBoardLanes,
    #[serde(default)]
    pub skills: Vec<BoardSkillEntry>,
    #[serde(default)]
    pub episodes_summary: EpisodesSummary,
    #[serde(default)]
    pub recent_episodes: Vec<SummaryEpisodeDigest>,
    #[serde(default)]
    pub files: BoardFiles,
    #[serde(default)]
    pub stats: EvolutionStatsReport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrcaItemActionRequest {
    pub item_id: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choice: Option<String>,
}

/// Full daemon input, including optimistic concurrency and an optional note.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct OrcaItemActionInput {
    #[serde(flatten)]
    pub request: OrcaItemActionRequest,
    pub expected_version: Option<u64>,
    pub note: Option<String>,
}

impl From<OrcaItemActionRequest> for OrcaItemActionInput {
    fn from(request: OrcaItemActionRequest) -> Self {
        Self {
            request,
            expected_version: None,
            note: None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrcaItemActionResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub item_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunProgress {
    #[serde(default)]
    pub total: usize,
    #[serde(default)]
    pub settled: usize,
    #[serde(default)]
    pub running: usize,
    #[serde(default)]
    pub waiting: usize,
    #[serde(default)]
    pub queued: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRecord {
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub initiator_bot_id: String,
    #[serde(default)]
    pub origin_chat_id: String,
    #[serde(default)]
    pub origin_turn_id: String,
    #[serde(default)]
    pub origin_channel: String,
    #[serde(default)]
    pub objective: String,
    #[serde(default)]
    pub delegation_depth: u8,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub summary_turn_id: Option<String>,
    #[serde(default)]
    pub summary_attempts: usize,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub completed_at: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DispatchRecord {
    #[serde(default)]
    pub dispatch_id: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub seq: usize,
    #[serde(default)]
    pub target_kind: String,
    #[serde(default)]
    pub target_bot_id: Option<String>,
    #[serde(default)]
    pub target_agent: Option<String>,
    #[serde(default)]
    pub repo_path: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub task_spec: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub attempt_no: u64,
    #[serde(default)]
    pub current_attempt_id: Option<String>,
    #[serde(default)]
    pub work_id: Option<String>,
    #[serde(default)]
    pub child_chat_id: Option<String>,
    #[serde(default)]
    pub child_turn_id: Option<String>,
    #[serde(default)]
    pub result_json: Option<String>,
    #[serde(default)]
    pub deadline_at: Option<u64>,
    #[serde(default)]
    pub settled_at: Option<u64>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionView {
    #[serde(default)]
    pub question_id: String,
    #[serde(default)]
    pub dispatch_id: String,
    #[serde(default)]
    pub attempt_id: String,
    #[serde(default)]
    pub event_id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub short_id: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub choices_json: Option<String>,
    #[serde(default)]
    pub choices: Vec<String>,
    #[serde(default)]
    pub allow_text: u8,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub answer_text: Option<String>,
    #[serde(default)]
    pub answered_by: Option<String>,
    #[serde(default)]
    pub version: u64,
    #[serde(default)]
    pub delivered_at: Option<u64>,
    #[serde(default)]
    pub delivery_attempts: u64,
    #[serde(default)]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub answered_at: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunSnapshotView {
    #[serde(default)]
    pub run: RunRecord,
    #[serde(default)]
    pub dispatches: Vec<DispatchRecord>,
    #[serde(default)]
    pub questions: Vec<QuestionView>,
    #[serde(default)]
    pub progress: RunProgress,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListRunsResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub runs: Vec<RunSnapshotView>,
    #[serde(default)]
    pub run: Option<RunSnapshotView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunAnswerRequest {
    pub question_id: String,
    #[serde(alias = "expected_version")]
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunAnswerResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<QuestionView>,
    #[serde(default)]
    pub delivery: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerKeepRequest {
    pub terminal_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerKeepResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub human_kept: Option<u8>,
    #[serde(default)]
    pub updated: usize,
    #[serde(default)]
    pub dispatch_status: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum RunCancelRequest {
    Run { run_id: String },
    Dispatch { dispatch_id: String },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunCancelResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub kept: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<RunRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch: Option<DispatchRecord>,
    #[serde(default)]
    pub taken_over_dispatches: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ThreadArchivePolicy {
    #[default]
    Always,
    IfEmpty,
    Never,
}

impl ThreadArchivePolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Always => "always",
            Self::IfEmpty => "if_empty",
            Self::Never => "never",
        }
    }
}

impl Serialize for ThreadArchivePolicy {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for ThreadArchivePolicy {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct PolicyVisitor;
        impl serde::de::Visitor<'_> for PolicyVisitor {
            type Value = ThreadArchivePolicy;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a boolean or one of \"always\", \"if_empty\", \"never\"")
            }

            fn visit_bool<E: serde::de::Error>(self, value: bool) -> Result<Self::Value, E> {
                Ok(if value {
                    ThreadArchivePolicy::Always
                } else {
                    ThreadArchivePolicy::Never
                })
            }

            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
                match value {
                    "always" => Ok(ThreadArchivePolicy::Always),
                    "if_empty" => Ok(ThreadArchivePolicy::IfEmpty),
                    "never" => Ok(ThreadArchivePolicy::Never),
                    other => Err(E::unknown_variant(other, &["always", "if_empty", "never"])),
                }
            }
        }
        deserializer.deserialize_any(PolicyVisitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadOpenRequest {
    pub chat_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_repo: Option<String>,
    #[serde(default = "default_true")]
    pub resume: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadOpenResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub bot_id: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default)]
    pub terminal_id: Option<String>,
    #[serde(default)]
    pub terminal_name: Option<String>,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub reused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadStopRequest {
    pub chat_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadStopResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub stopped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadCloseRequest {
    pub chat_id: String,
    #[serde(default)]
    pub archive: ThreadArchivePolicy,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadCloseResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub stopped: bool,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectEntry {
    pub name: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectsSyncRequest {
    #[serde(default)]
    pub projects: Vec<ProjectEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectsSyncResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProposalActionRequest {
    pub proposal_id: String,
    pub action: ProposalAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_content: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProposalActionResult {
    pub proposal_id: String,
    pub action: ProposalAction,
    pub accepted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProposalActionResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<ProposalActionResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    #[default]
    None,
    Ask,
    Auto,
}

impl PermissionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            PermissionMode::None => "none",
            PermissionMode::Ask => "ask",
            PermissionMode::Auto => "auto",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    Deny,
}

impl ApprovalDecision {
    pub fn as_str(self) -> &'static str {
        match self {
            ApprovalDecision::AllowOnce => "allow_once",
            ApprovalDecision::AllowSession => "allow_session",
            ApprovalDecision::Deny => "deny",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalResolutionReason {
    User,
    SessionRule,
    SafeReadonly,
    Timeout,
    Cancelled,
    ProcessExit,
    ModeDowngrade,
}

impl ApprovalResolutionReason {
    pub fn as_str(self) -> &'static str {
        match self {
            ApprovalResolutionReason::User => "user",
            ApprovalResolutionReason::SessionRule => "session_rule",
            ApprovalResolutionReason::SafeReadonly => "safe_readonly",
            ApprovalResolutionReason::Timeout => "timeout",
            ApprovalResolutionReason::Cancelled => "cancelled",
            ApprovalResolutionReason::ProcessExit => "process_exit",
            ApprovalResolutionReason::ModeDowngrade => "mode_downgrade",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolApprovalRequestPayload {
    pub approval_id: String,
    #[serde(default)]
    pub request_id: String,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub turn_id: String,
    #[serde(default)]
    pub tool_name: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub decision_reason: Option<String>,
    #[serde(default)]
    pub rule_key: Option<String>,
    #[serde(default)]
    pub allow_session_supported: bool,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolApprovalResolvedPayload {
    pub approval_id: String,
    #[serde(default)]
    pub request_id: String,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub turn_id: String,
    #[serde(default)]
    pub tool_name: String,
    #[serde(default)]
    pub summary: String,
    pub decision: ApprovalDecision,
    pub reason: ApprovalResolutionReason,
    #[serde(default)]
    pub rule_key: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatApprovalsResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub chat_id: String,
    #[serde(default)]
    pub last_seq: u64,
    #[serde(default)]
    pub approvals: Vec<ToolApprovalRequestPayload>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecideApprovalRequest {
    pub chat_id: String,
    pub approval_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub decision: ApprovalDecision,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecideApprovalResponse {
    #[serde(default)]
    pub ok: bool,
    pub approval_id: String,
    pub decision: ApprovalDecision,
    #[serde(default)]
    pub already_resolved: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionsResponse {
    #[serde(default)]
    pub ok: bool,
    pub bot_id: String,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    #[serde(default)]
    pub approval_timeout_ms: u64,
    #[serde(default)]
    pub extra_allowed_tools: Vec<String>,
    #[serde(default)]
    pub supported_providers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetPermissionModeRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    pub permission_mode: PermissionMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProposalAction {
    Adopt,
    Edit,
    Ignore,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsClientFrame {
    Auth {
        token: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
        #[serde(default)]
        after_seq: u64,
    },
    Subscribe {
        #[serde(skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
        #[serde(default)]
        after_seq: u64,
    },
    Ping,
    ChatSend {
        #[serde(skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
        #[serde(flatten)]
        message: ChatMessage,
    },
    ChatCancel {
        #[serde(skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    WorkerKeep {
        terminal_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        work_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    ProposalAction {
        proposal_id: String,
        action: ProposalAction,
        #[serde(skip_serializing_if = "Option::is_none")]
        edited_content: Option<String>,
    },
    Correction(CorrectionRequest),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsServerFrame {
    AuthOk {
        #[serde(default)]
        chat_id: Option<String>,
        #[serde(default)]
        after_seq: u64,
        #[serde(default)]
        active_model: Option<ModelSelection>,
    },
    Subscribed {
        #[serde(default)]
        chat_id: Option<String>,
        #[serde(default)]
        after_seq: u64,
        #[serde(default)]
        active_model: Option<ModelSelection>,
    },
    Pong {
        #[serde(default)]
        ts: Option<u64>,
    },
    Event {
        seq: u64,
        #[serde(default)]
        chat_id: String,
        #[serde(default)]
        turn_id: Option<String>,
        kind: String,
        #[serde(default)]
        payload: Value,
        #[serde(default)]
        created_at: Option<u64>,
    },
    Ack {
        #[serde(default)]
        client_msg_id: Option<String>,
        #[serde(default)]
        turn_id: Option<String>,
        #[serde(default)]
        duplicate: Option<bool>,
    },
    ChatCancelOk {
        #[serde(default)]
        chat_id: Option<String>,
        #[serde(default)]
        turn_id: Option<String>,
        #[serde(default)]
        cancelled: bool,
    },
    CorrectionOk {
        correction: CorrectionRecord,
    },
    Error {
        #[serde(default)]
        code: Option<String>,
        #[serde(default)]
        reason: Option<String>,
        #[serde(default)]
        message: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

impl WsServerFrame {
    pub fn into_event(self) -> Option<ChatEventRecord> {
        match self {
            WsServerFrame::Event {
                seq,
                chat_id,
                turn_id,
                kind,
                payload,
                created_at,
            } => Some(ChatEventRecord {
                seq,
                chat_id,
                turn_id,
                kind,
                payload,
                created_at,
            }),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_turn_status_connecting_rules() {
        let cold: TurnStatusPayload = serde_json::from_value(json!({
            "status": "running",
            "phase": "starting",
            "session_state": "cold_start",
            "session_reused": false
        }))
        .unwrap();
        assert!(cold.is_connecting(true));

        let reused: TurnStatusPayload = serde_json::from_value(json!({
            "status": "running",
            "phase": "starting",
            "session_state": "reused",
            "session_reused": true
        }))
        .unwrap();
        assert!(!reused.is_connecting(false));

        let ready: TurnStatusPayload = serde_json::from_value(json!({
            "status": "running",
            "phase": "starting",
            "session_state": "ready"
        }))
        .unwrap();
        assert!(!ready.is_connecting(false));

        let legacy: TurnStatusPayload = serde_json::from_value(json!({
            "status": "running",
            "phase": "starting"
        }))
        .unwrap();
        assert!(legacy.is_connecting(false));
        assert!(!legacy.is_connecting(true));
    }

    #[test]
    fn classifies_ephemeral_command_tools() {
        for tool in [
            "command_execution",
            "Bash",
            "run_command",
            "run_shell_command",
        ] {
            let ev: ToolEventPayload = serde_json::from_value(json!({
                "tool": tool,
                "state": "running"
            }))
            .unwrap();
            assert!(ev.is_ephemeral_command(), "{tool} should be ephemeral");
        }
        let by_kind: ToolEventPayload = serde_json::from_value(json!({
            "tool": "custom_shell",
            "tool_kind": "command_execution",
            "state": "running"
        }))
        .unwrap();
        assert!(by_kind.is_ephemeral_command());

        let permanent: ToolEventPayload = serde_json::from_value(json!({
            "tool": "read_file",
            "state": "running"
        }))
        .unwrap();
        assert!(!permanent.is_ephemeral_command());
    }

    #[test]
    fn roundtrips_ws_frames_and_ignores_unknown() {
        let auth = serde_json::to_value(WsClientFrame::Auth {
            token: "tok".into(),
            chat_id: Some("default".into()),
            after_seq: 42,
        })
        .unwrap();
        assert_eq!(
            auth,
            json!({"type": "auth", "token": "tok", "chat_id": "default", "after_seq": 42})
        );

        let event = json!({
            "type": "event",
            "seq": 99,
            "chat_id": "default",
            "turn_id": "turn_1",
            "kind": "thinking_delta",
            "payload": {"text": "checking", "source": "summary"},
            "created_at": 1700000000
        });
        let ev: WsServerFrame = serde_json::from_value(event.clone()).unwrap();
        assert_eq!(serde_json::to_value(&ev).unwrap(), event);
        let rec = ev.into_event().expect("event record");
        assert_eq!(rec.seq, 99);
        assert_eq!(rec.kind, "thinking_delta");

        let unknown: WsServerFrame =
            serde_json::from_value(json!({"type": "future_frame", "x": 1})).unwrap();
        assert_eq!(unknown, WsServerFrame::Unknown);
    }

    #[test]
    fn accepts_ts_client_frames_with_optional_chat_scope() {
        for frame in [
            json!({"type": "auth", "token": "tok", "after_seq": 0}),
            json!({"type": "subscribe", "after_seq": 0}),
            json!({"type": "chat_cancel", "turn_id": "turn_1"}),
            json!({
                "type": "chat_send", "client_msg_id": "m1", "text": "测试",
                "provider": "codex", "scope_space_id": "space_1", "scope_repo": "herdr-bot",
                "context_refs": [{"kind": "repo", "id": "herdr-bot"}]
            }),
            json!({"type": "worker_keep", "terminal_id": "t1", "reason": "review"}),
            json!({"type": "proposal_action", "proposal_id": "p1", "action": "adopt"}),
            json!({"type": "correction", "quoted_text": "before", "note": "after"}),
        ] {
            let decoded: WsClientFrame = serde_json::from_value(frame.clone()).unwrap();
            assert_eq!(serde_json::to_value(decoded).unwrap(), frame);
        }

        let auth: WsClientFrame =
            serde_json::from_value(json!({"type": "auth", "token": "tok"})).unwrap();
        assert!(matches!(
            auth,
            WsClientFrame::Auth {
                chat_id: None,
                after_seq: 0,
                ..
            }
        ));
        let subscribe: WsClientFrame =
            serde_json::from_value(json!({"type": "subscribe"})).unwrap();
        assert_eq!(
            subscribe,
            WsClientFrame::Subscribe {
                chat_id: None,
                after_seq: 0
            }
        );
    }

    #[test]
    fn http_chat_input_accepts_tui_payload_and_ts_defaults() {
        let request = SendChatRequest {
            chat_id: "chat_1".into(),
            client_msg_id: "m1".into(),
            text: "hello".into(),
            channel: "herdr_local".into(),
            scope_repo: Some("herdr-bot".into()),
            model: Some("model_1".into()),
            provider: None,
            effort: None,
        };
        let input: SendChatInput =
            serde_json::from_value(serde_json::to_value(&request).unwrap()).unwrap();
        assert_eq!(input.chat_id, request.chat_id);
        assert_eq!(input.message.scope_repo, request.scope_repo);
        assert_eq!(input.message.model_selection.model, request.model);

        let input: SendChatInput =
            serde_json::from_value(json!({"client_msg_id": "m2", "text": "hello"})).unwrap();
        assert_eq!(input.chat_id, "default");
        assert_eq!(input.channel, "herdr_local");
        assert!(input.message.context_refs.is_empty());
    }

    #[test]
    fn parses_new_thin_route_responses() {
        let turns: ChatTurnsResponse = serde_json::from_value(json!({
            "ok": true,
            "chat_id": "default",
            "bot_id": "main",
            "last_seq": 15,
            "turns": [{
                "turn_id": "t1",
                "chat_id": "default",
                "turn_kind": "user",
                "status": "succeeded",
                "user_text": "hi",
                "reply_md": "hello"
            }]
        }))
        .unwrap();
        assert_eq!(turns.last_seq, 15);
        assert_eq!(turns.turns.len(), 1);

        let recall: MemoryRecallResponse = serde_json::from_value(json!({
            "ok": true,
            "repo_slug": "herdr-bot",
            "pitfalls": [{
                "episode_id": "ep1",
                "title": "WAL lock",
                "verified_level": "pitfall",
                "pitfalls_md": "use WAL",
                "summary_md": "summary"
            }],
            "user_corrections": ["Enable WAL"],
            "episodes": []
        }))
        .unwrap();
        assert_eq!(recall.pitfalls[0].title, "WAL lock");
        assert_eq!(recall.user_corrections, vec!["Enable WAL"]);

        let clear: ChatClearResponse = serde_json::from_value(json!({
            "ok": true,
            "chat_id": "default",
            "context_epoch": 2,
            "frozen_memory_epoch": 2,
            "cleared_after_rowid": 14,
            "last_seq": 42
        }))
        .unwrap();
        assert!(clear.ok);
        assert_eq!(clear.context_epoch, 2);
        assert_eq!(clear.frozen_memory_epoch, 2);
        assert_eq!(clear.cleared_after_rowid, 14);
        assert_eq!(clear.last_seq, 42);

        let threads: ChatThreadsResponse = serde_json::from_value(json!({
            "ok": true,
            "bot_id": "main",
            "threads": [{
                "chat_id": "default",
                "title": "Home",
                "scope_repo": "herdr-bot",
                "is_home": true,
                "context_epoch": 2,
                "updated_at": 1700000000000u64,
                "archived_at": null,
                "last_turn_preview": "你好"
            }]
        }))
        .unwrap();
        assert!(threads.ok);
        assert_eq!(threads.bot_id, "main");
        assert_eq!(threads.threads.len(), 1);
        assert!(threads.threads[0].is_home);
        assert_eq!(threads.threads[0].last_turn_preview.as_deref(), Some("你好"));
    }

    #[test]
    fn parses_stage_1b_worker_thread_and_board_dtos() {
        let answer: RunAnswerRequest = serde_json::from_value(json!({
            "question_id": "q_1",
            "expected_version": 3,
            "choice": "yes"
        }))
        .unwrap();
        assert_eq!(answer.version, 3);
        assert_eq!(answer.choice.as_deref(), Some("yes"));

        assert!(
            serde_json::from_value::<RunCancelRequest>(json!({
                "run_id": "r1",
                "dispatch_id": "d1"
            }))
            .is_err()
        );
        assert_eq!(
            serde_json::from_value::<RunCancelRequest>(json!({ "dispatch_id": "d1" })).unwrap(),
            RunCancelRequest::Dispatch {
                dispatch_id: "d1".into()
            }
        );

        let close_bool: ThreadCloseRequest =
            serde_json::from_value(json!({ "chat_id": "c1", "archive": false })).unwrap();
        assert_eq!(close_bool.archive, ThreadArchivePolicy::Never);
        let close_mode: ThreadCloseRequest =
            serde_json::from_value(json!({ "chat_id": "c1", "archive": "if_empty" })).unwrap();
        assert_eq!(close_mode.archive, ThreadArchivePolicy::IfEmpty);
        let close_default: ThreadCloseRequest =
            serde_json::from_value(json!({ "chat_id": "c1" })).unwrap();
        assert_eq!(close_default.archive, ThreadArchivePolicy::Always);
        assert!(
            serde_json::from_value::<ThreadCloseRequest>(json!({ "chat_id": "c1", "archive": "bogus" }))
                .is_err()
        );

        let open: ThreadOpenRequest = serde_json::from_value(json!({ "chat_id": "default" })).unwrap();
        assert!(open.resume);

        let proposal: ProposalActionRequest = serde_json::from_value(json!({
            "proposal_id": "prop_1",
            "action": "edit",
            "edited_content": "updated"
        }))
        .unwrap();
        assert_eq!(proposal.action, ProposalAction::Edit);

        let legacy_board: OrcaBoardResponse = serde_json::from_value(json!({
            "ok": true,
            "bots": [{ "id": "main", "name": "Bot", "home_chat": { "chat_id": "default" } }],
            "board": { "needs_you": [{ "item_id": "i1", "title": "Approve" }] }
        }))
        .unwrap();
        assert!(legacy_board.bots[0].threads.is_empty());
        assert_eq!(legacy_board.board.needs_you[0].payload, json!({}));
        assert!(!legacy_board.files.soul.exists);
    }
}
