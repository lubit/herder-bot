use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use reqwest::redirect::Policy;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use thiserror::Error;

use crate::types::*;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("endpoint file error: {0}")]
    EndpointIo(String),
    #[error("daemon is not running or unhealthy")]
    DaemonUnavailable,
    #[error("HTTP {status}{detail}")]
    HttpStatus { status: u16, detail: String },
    #[error("HTTP request failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("JSON parse error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("WebSocket error: {0}")]
    Ws(String),
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

pub fn default_state_dir() -> PathBuf {
    std::env::var_os("HERDR_BOT_STATE_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".local").join("state").join("herdr-bot"))
}

pub fn default_config_dir() -> PathBuf {
    std::env::var_os("HERDR_BOT_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".config").join("herdr-core"))
}

pub fn read_endpoint_file(state_dir: &Path) -> Result<EndpointFile, ProtocolError> {
    let path = state_dir.join("endpoint.json");
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| ProtocolError::EndpointIo(format!("{}: {e}", path.display())))?;
    let ep: EndpointFile = serde_json::from_str(&raw)?;
    if ep.port == 0 || ep.token.len() < 16 || ep.pid == 0 || ep.generation == 0 {
        return Err(ProtocolError::EndpointIo("invalid endpoint.json fields".into()));
    }
    Ok(ep)
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Ok(raw_pid) = i32::try_from(pid) else {
        return false;
    };
    if raw_pid <= 0 {
        return false;
    }
    // SAFETY: `kill(pid, 0)` only checks process existence without delivering a signal.
    let rc = unsafe { kill(raw_pid, 0) };
    if rc == 0 {
        return true;
    }
    matches!(std::io::Error::last_os_error().raw_os_error(), Some(1))
}

#[cfg(not(unix))]
fn is_pid_alive(_pid: u32) -> bool {
    true
}

pub async fn detect_live_endpoint(state_dir: &Path) -> Option<EndpointFile> {
    let ep = read_endpoint_file(state_dir).ok()?;
    if !is_pid_alive(ep.pid) {
        return None;
    }
    let client = DaemonClient::new(ep.clone()).ok()?;
    let health = client.health().await.ok()?;
    if !health.ok {
        return None;
    }
    if health.pid.unwrap_or(ep.pid) != ep.pid {
        return None;
    }
    if health.generation.unwrap_or(ep.generation) != ep.generation {
        return None;
    }
    Some(ep)
}

#[derive(Debug, Clone)]
pub struct DaemonClient {
    endpoint: EndpointFile,
    base_url: String,
    http: reqwest::Client,
}

impl DaemonClient {
    pub fn new(endpoint: EndpointFile) -> Result<Self, ProtocolError> {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        let bearer = format!("Bearer {}", endpoint.token);
        let auth_val = HeaderValue::from_str(&bearer)
            .map_err(|e| ProtocolError::EndpointIo(format!("invalid token header: {e}")))?;
        headers.insert(AUTHORIZATION, auth_val);

        let http = reqwest::Client::builder()
            .default_headers(headers)
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_millis(1_500))
            .build()?;

        let base_url = format!("http://127.0.0.1:{}", endpoint.port);
        Ok(Self {
            endpoint,
            base_url,
            http,
        })
    }

    pub fn endpoint(&self) -> &EndpointFile {
        &self.endpoint
    }

    pub fn ws_url(&self) -> String {
        format!("ws://127.0.0.1:{}/v1/ws", self.endpoint.port)
    }

    async fn get_json<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
        timeout: Duration,
    ) -> Result<T, ProtocolError> {
        let url = format!("{}{}", self.base_url, path);
        let mut req = self.http.get(&url).timeout(timeout);
        if !query.is_empty() {
            req = req.query(query);
        }
        let resp = req.send().await?;
        parse_response(resp).await
    }

    async fn post_json<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        timeout: Duration,
    ) -> Result<T, ProtocolError> {
        let url = format!("{}{}", self.base_url, path);
        let resp = self.http.post(&url).json(body).timeout(timeout).send().await?;
        parse_response(resp).await
    }

    pub async fn health(&self) -> Result<HealthResponse, ProtocolError> {
        self.get_json("/v1/health", &[], Duration::from_millis(800)).await
    }

    pub async fn send_chat(&self, req: &SendChatRequest) -> Result<SendChatResponse, ProtocolError> {
        self.post_json("/v1/chat/send", req, Duration::from_secs(5)).await
    }

    pub async fn cancel_chat(&self, req: &CancelChatRequest) -> Result<CancelChatResponse, ProtocolError> {
        self.post_json("/v1/chat/cancel", req, Duration::from_secs(5)).await
    }

    pub async fn list_events(
        &self,
        chat_id: &str,
        after_seq: u64,
        limit: usize,
    ) -> Result<EventsPage, ProtocolError> {
        self.get_json(
            "/v1/chat/events",
            &[
                ("chat_id", chat_id.to_string()),
                ("after_seq", after_seq.to_string()),
                ("limit", limit.to_string()),
            ],
            Duration::from_millis(2_000),
        )
        .await
    }

    pub async fn latest_seq_fallback(&self, chat_id: &str) -> Result<u64, ProtocolError> {
        let mut cursor = 0u64;
        for _ in 0..20 {
            let page = self.list_events(chat_id, cursor, 500).await?;
            let last = page.last_seq.unwrap_or(cursor);
            if page.events.len() < 500 || last <= cursor {
                return Ok(last);
            }
            cursor = last;
        }
        Ok(cursor)
    }

    pub async fn chat_turns(
        &self,
        chat_id: &str,
        limit: usize,
    ) -> Result<ChatTurnsResponse, ProtocolError> {
        self.get_json(
            "/v1/chat/turns",
            &[("chat_id", chat_id.to_string()), ("limit", limit.to_string())],
            Duration::from_secs(5),
        )
        .await
    }

    pub async fn ensure_chat(
        &self,
        req: &ChatEnsureRequest,
    ) -> Result<ChatEnsureResponse, ProtocolError> {
        self.post_json("/v1/chat/ensure", req, Duration::from_secs(5)).await
    }

    pub async fn chat_clear(
        &self,
        chat_id: Option<&str>,
    ) -> Result<ChatClearResponse, ProtocolError> {
        let req = ChatClearRequest {
            chat_id: chat_id.map(ToOwned::to_owned),
        };
        self.post_json("/v1/chat/clear", &req, Duration::from_secs(5)).await
    }

    pub async fn chat_threads(
        &self,
        bot_id: Option<&str>,
        include_archived: bool,
    ) -> Result<ChatThreadsResponse, ProtocolError> {
        let mut q = vec![(
            "include_archived",
            if include_archived { "1" } else { "0" }.to_string(),
        )];
        if let Some(id) = bot_id.filter(|s| !s.is_empty()) {
            q.push(("bot_id", id.to_string()));
        }
        self.get_json("/v1/chat/threads", &q, Duration::from_secs(5))
            .await
    }

    pub async fn orca_board(
        &self,
        repo_scope: Option<&str>,
    ) -> Result<OrcaBoardResponse, ProtocolError> {
        let mut q = Vec::new();
        if let Some(repo) = repo_scope.filter(|s| !s.is_empty()) {
            q.push(("repo_scope", repo.to_string()));
        }
        self.get_json("/v1/orca/board", &q, Duration::from_secs(5)).await
    }

    pub async fn stats(&self, repo_scope: Option<&str>) -> Result<StatsResponse, ProtocolError> {
        let mut q = Vec::new();
        if let Some(repo) = repo_scope.filter(|s| !s.is_empty()) {
            q.push(("repo_scope", repo.to_string()));
        }
        self.get_json("/v1/stats", &q, Duration::from_secs(5)).await
    }

    pub async fn models(&self, bot_id: Option<&str>) -> Result<ModelCatalog, ProtocolError> {
        let mut q = Vec::new();
        if let Some(id) = bot_id.filter(|id| !id.is_empty() && *id != "main") {
            q.push(("bot_id", id.to_string()));
        }
        self.get_json("/v1/models", &q, Duration::from_secs(5)).await
    }

    pub async fn select_model(
        &self,
        req: &SelectModelRequest,
    ) -> Result<SelectModelResponse, ProtocolError> {
        self.post_json("/v1/models/select", req, Duration::from_secs(5))
            .await
    }

    pub async fn orca_item_action(
        &self,
        req: &OrcaItemActionRequest,
    ) -> Result<OrcaItemActionResponse, ProtocolError> {
        self.post_json("/v1/orca/items/action", req, Duration::from_secs(5))
            .await
    }

    pub async fn list_runs(
        &self,
        bot_id: Option<&str>,
        status: Option<&str>,
        limit: usize,
    ) -> Result<ListRunsResponse, ProtocolError> {
        let mut q = vec![("limit", limit.to_string())];
        if let Some(id) = bot_id.filter(|s| !s.is_empty()) {
            q.push(("bot_id", id.to_string()));
        }
        if let Some(st) = status.filter(|s| !s.is_empty()) {
            q.push(("status", st.to_string()));
        }
        self.get_json("/v1/orca/runs", &q, Duration::from_secs(5)).await
    }

    pub async fn get_run(
        &self,
        run_id: &str,
        bot_id: Option<&str>,
    ) -> Result<ListRunsResponse, ProtocolError> {
        let mut q = vec![("run_id", run_id.to_string())];
        if let Some(id) = bot_id.filter(|s| !s.is_empty()) {
            q.push(("bot_id", id.to_string()));
        }
        match self.get_json("/v1/orca/runs", &q, Duration::from_secs(5)).await {
            Ok(res) => Ok(res),
            Err(ProtocolError::HttpStatus { status: 404, .. }) => {
                self.get_json("/v1/orca/runs/get", &q, Duration::from_secs(5))
                    .await
            }
            Err(err) => Err(err),
        }
    }

    pub async fn answer_run_question(
        &self,
        req: &RunAnswerRequest,
    ) -> Result<RunAnswerResponse, ProtocolError> {
        self.post_json("/v1/orca/runs/answer", req, Duration::from_secs(5))
            .await
    }

    pub async fn cancel_run_or_dispatch(
        &self,
        req: &RunCancelRequest,
    ) -> Result<RunCancelResponse, ProtocolError> {
        self.post_json("/v1/orca/runs/cancel", req, Duration::from_secs(5))
            .await
    }

    pub async fn worker_keep(
        &self,
        req: &WorkerKeepRequest,
    ) -> Result<WorkerKeepResponse, ProtocolError> {
        self.post_json("/v1/worker/keep", req, Duration::from_secs(5))
            .await
    }

    pub async fn memory_recall(
        &self,
        repo_slug: &str,
        query: Option<&str>,
        limit: usize,
        bot_id: Option<&str>,
    ) -> Result<MemoryRecallResponse, ProtocolError> {
        let mut q = vec![
            ("repo_slug", repo_slug.to_string()),
            ("limit", limit.to_string()),
        ];
        if let Some(query_str) = query.filter(|s| !s.is_empty()) {
            q.push(("query", query_str.to_string()));
        }
        if let Some(id) = bot_id.filter(|s| !s.is_empty() && *s != "main") {
            q.push(("bot_id", id.to_string()));
        }
        self.get_json("/v1/memory/recall", &q, Duration::from_secs(5))
            .await
    }

    pub async fn worker_dispatch(
        &self,
        req: &WorkerDispatchRequest,
    ) -> Result<WorkerDispatchResponse, ProtocolError> {
        self.post_json("/v1/worker/dispatch", req, Duration::from_secs(15))
            .await
    }

    pub async fn get_approvals(
        &self,
        chat_id: &str,
    ) -> Result<ChatApprovalsResponse, ProtocolError> {
        self.get_json(
            "/v1/chat/approvals",
            &[("chat_id", chat_id.to_string())],
            Duration::from_secs(5),
        )
        .await
    }

    pub async fn decide_approval(
        &self,
        req: &DecideApprovalRequest,
    ) -> Result<DecideApprovalResponse, ProtocolError> {
        self.post_json("/v1/chat/approvals/decide", req, Duration::from_secs(5))
            .await
    }

    pub async fn get_permissions(
        &self,
        bot_id: Option<&str>,
    ) -> Result<PermissionsResponse, ProtocolError> {
        let target = bot_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main");
        self.get_json(
            "/v1/permissions",
            &[("bot_id", target.to_string())],
            Duration::from_secs(5),
        )
        .await
    }

    pub async fn set_permission_mode(
        &self,
        req: &SetPermissionModeRequest,
    ) -> Result<PermissionsResponse, ProtocolError> {
        self.post_json("/v1/permissions", req, Duration::from_secs(5))
            .await
    }
}

async fn parse_response<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T, ProtocolError> {
    let status = resp.status();
    let bytes = resp.bytes().await?;
    if !status.is_success() {
        let detail = extract_error_detail(&bytes);
        return Err(ProtocolError::HttpStatus {
            status: status.as_u16(),
            detail,
        });
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn extract_error_detail(bytes: &[u8]) -> String {
    if let Ok(val) = serde_json::from_slice::<Value>(bytes) {
        for key in ["message", "reason", "error"] {
            if let Some(msg) = val.get(key).and_then(Value::as_str) {
                let trimmed = msg.trim();
                if !trimmed.is_empty() {
                    return format!(": {trimmed}");
                }
            }
        }
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_error_detail_with_priority() {
        assert_eq!(
            extract_error_detail(br#"{"error":"bad","reason":"why","message":"top"}"#),
            ": top"
        );
        assert_eq!(
            extract_error_detail(br#"{"error":"bad","reason":"why"}"#),
            ": why"
        );
        assert_eq!(extract_error_detail(br#"{"error":"bad"}"#), ": bad");
        assert_eq!(extract_error_detail(b"plain text"), "");
    }

    #[test]
    fn validates_endpoint_file_parsing() {
        let dir = std::env::temp_dir().join(format!("herdr-ep-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("endpoint.json");
        std::fs::write(
            &path,
            r#"{"port":42123,"token":"0123456789abcdef0123456789abcdef","pid":1234,"generation":2}"#,
        )
        .unwrap();
        let ep = read_endpoint_file(&dir).unwrap();
        assert_eq!(ep.port, 42123);
        assert_eq!(ep.generation, 2);
        std::fs::remove_dir_all(&dir).ok();
    }
}
