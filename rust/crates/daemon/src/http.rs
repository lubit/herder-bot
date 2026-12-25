use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, FromRequest, FromRequestParts, Query, Request, State};
use axum::http::{HeaderMap, StatusCode, header, request::Parts};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use herdr_bot_core::CoreError;
use herdr_bot_protocol::{
    CancelChatRequest, CancelChatResponse, ChatApprovalsResponse, ChatClearRequest,
    ChatClearResponse, ChatEnsureRequest, ChatEnsureResponse, ChatThreadsResponse,
    ChatTurnsResponse, ContextRef, CorrectionRequest, DecideApprovalRequest,
    DecideApprovalResponse, EventsPage, HealthResponse, MemoryRecallResponse, ModelSelectionPatch,
    OrcaBoardResponse, OrcaItemActionInput, OrcaItemActionResponse, PermissionsResponse,
    SelectModelRequest, SelectModelResponse, SendChatInput, SendChatResponse,
    SetPermissionModeRequest, StatsResponse, SummaryResponse,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::server::ServerState;
use crate::worker_http;
use crate::ws;

pub(crate) const CHANNEL: &str = "herdr_local";
pub(crate) const DEFAULT_CHAT: &str = "default";
pub(crate) const MAX_REQUEST_BYTES: usize = 1024 * 1024;

const LEGACY_ROUTES: &[&str] = &[
    "/v1/stats",
    "/v1/summary",
    "/v1/orca/board",
    "/v1/chat/events",
    "/v1/chat/send",
    "/v1/worker/keep",
    "/v1/proposals/action",
    "/v1/orca/items/action",
    "/v1/corrections",
];

pub(crate) fn router(state: ServerState) -> Router {
    let authenticated = Router::new()
        .route("/v1/chat/send", post(chat_send))
        .route("/v1/chat/cancel", post(chat_cancel))
        .route("/v1/chat/events", get(chat_events))
        .route("/v1/chat/turns", get(chat_turns))
        .route("/v1/chat/ensure", post(chat_ensure))
        .route("/v1/chat/clear", post(chat_clear))
        .route("/v1/chat/threads", get(chat_threads))
        .route("/v1/chat/approvals", get(chat_approvals))
        .route("/v1/chat/approvals/decide", post(decide_chat_approval))
        .route("/v1/permissions", get(get_permissions).post(set_permission_mode))
        .route("/v1/models", get(models))
        .route("/v1/models/select", post(select_model))
        .route("/v1/orca/board", get(orca_board))
        .route("/v1/orca/items/action", post(orca_item_action))
        .route("/v1/stats", get(stats))
        .route("/v1/summary", get(summary))
        .route("/v1/memory/recall", get(memory_recall))
        .route("/v1/orca/runs", get(list_runs))
        .route("/v1/orca/runs/get", get(list_runs))
        .route("/v1/orca/runs/answer", post(worker_http::runs_answer))
        .route("/v1/orca/runs/cancel", post(worker_http::runs_cancel))
        .route("/v1/worker/dispatch", post(worker_http::worker_dispatch))
        .route("/v1/worker/keep", post(worker_http::worker_keep))
        .route("/v1/threads/open", post(worker_http::threads_open))
        .route("/v1/threads/stop", post(worker_http::threads_stop))
        .route("/v1/threads/close", post(worker_http::threads_close))
        .route("/v1/projects/sync", post(worker_http::projects_sync))
        .route("/v1/proposals/action", post(worker_http::proposals_action))
        .route("/v1/corrections", post(correction));

    authenticated
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .route("/v1/health", get(health))
        .route("/v1/ws", get(ws::upgrade))
        .fallback(not_found)
        .method_not_allowed_fallback(not_found)
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .layer(middleware::from_fn(no_store))
        .with_state(state)
}

fn http_token(headers: &HeaderMap, legacy: bool) -> Option<&str> {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            let (scheme, token) = value.split_once(' ')?;
            scheme.eq_ignore_ascii_case("bearer").then(|| token.trim())
        });
    bearer.or_else(|| {
        if !legacy {
            return None;
        }
        Some(headers.get("x-bot-token")?.to_str().ok()?.trim())
    })
}

async fn authenticate(State(state): State<ServerState>, req: Request, next: Next) -> Response {
    let legacy = LEGACY_ROUTES.contains(&req.uri().path());
    if http_token(req.headers(), legacy).is_some_and(|token| state.authenticates(token)) {
        next.run(req).await
    } else {
        ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized").into_response()
    }
}

async fn no_store(req: Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}

async fn not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "not_found")
}

#[derive(Debug)]
pub(crate) struct ApiError {
    status: StatusCode,
    pub(crate) code: &'static str,
    pub(crate) message: Option<String>,
    extra: Option<serde_json::Map<String, Value>>,
}

pub(crate) type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub(crate) fn new(status: StatusCode, code: &'static str) -> Self {
        Self {
            status,
            code,
            message: None,
            extra: None,
        }
    }

    pub(crate) fn with_message(mut self, message: String) -> Self {
        self.message = Some(message);
        self
    }

    pub(crate) fn with_extra(mut self, extra: serde_json::Map<String, Value>) -> Self {
        self.extra = Some(extra);
        self
    }

    fn invalid_query(field: &str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_query").with_message(format!("Invalid {field}"))
    }
}

impl From<CoreError> for ApiError {
    fn from(error: CoreError) -> Self {
        match error {
            CoreError::InvalidInput(message) => {
                let code = ["adopt_failed", "invalid_proposal_payload", "invalid_action"]
                    .into_iter()
                    .find(|code| {
                        message == *code
                            || message
                                .strip_prefix(code)
                                .is_some_and(|rest| rest.starts_with(':'))
                    })
                    .unwrap_or("invalid_payload");
                Self::new(StatusCode::BAD_REQUEST, code).with_message(message)
            }
            CoreError::Unauthorized => Self::new(StatusCode::UNAUTHORIZED, "unauthorized"),
            CoreError::Forbidden(message) => {
                let code = ["approval_chat_mismatch"]
                    .into_iter()
                    .find(|code| {
                        message == *code
                            || message
                                .strip_prefix(code)
                                .is_some_and(|rest| rest.starts_with(':'))
                    })
                    .unwrap_or("forbidden");
                Self::new(StatusCode::FORBIDDEN, code).with_message(message)
            }
            CoreError::NotFound(message) => {
                let code = ["bot_not_found", "item_not_found", "run_not_found"]
                    .into_iter()
                    .find(|code| {
                        message == *code
                            || message
                                .strip_prefix(code)
                                .is_some_and(|rest| rest.starts_with(':'))
                    })
                    .unwrap_or("not_found");
                Self::new(StatusCode::NOT_FOUND, code).with_message(message)
            }
            CoreError::Conflict { code, message } => {
                Self::new(StatusCode::CONFLICT, code).with_message(message)
            }
            CoreError::Unavailable { code, message } => {
                Self::new(StatusCode::SERVICE_UNAVAILABLE, code).with_message(message)
            }
            CoreError::Internal(_) => {
                Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            }
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = json!({ "ok": false, "error": self.code });
        if let Some(message) = self.message {
            body["message"] = Value::String(message);
        }
        if let (Some(extra), Some(map)) = (self.extra, body.as_object_mut()) {
            for (k, v) in extra {
                map.insert(k, v);
            }
        }
        (self.status, Json(body)).into_response()
    }
}

pub(crate) struct Payload<T>(pub(crate) T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for Payload<T> {
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> ApiResult<Self> {
        // TS accepts JSON bodies even when the client omitted Content-Type.
        let invalid = || ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload");
        let bytes = Bytes::from_request(req, state)
            .await
            .map_err(|_| invalid())?;
        serde_json::from_slice(&bytes)
            .map(Self)
            .map_err(|_| invalid())
    }
}

struct Params<T>(T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequestParts<S> for Params<T> {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> ApiResult<Self> {
        Query::from_request_parts(parts, state)
            .await
            .map(|Query(value)| Self(value))
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "invalid_query"))
    }
}

fn compact_api_error(error: CoreError) -> ApiError {
    let mut api = ApiError::from(error);
    api.message = None;
    api
}

pub(crate) fn valid_length(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.encode_utf16().count())
}

pub(crate) fn valid_chat(value: &str) -> bool {
    valid_length(value, 1, 128)
}

pub(crate) fn valid_strict_chat_id(value: &str) -> bool {
    valid_chat(value) && !value.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

pub(crate) fn valid_cursor(seq: u64) -> bool {
    i64::try_from(seq).is_ok()
}

fn valid_scope_id(id: &str) -> bool {
    valid_length(id, 1, 512) && !id.bytes().any(|byte| byte.is_ascii_control())
}

fn valid_bot(id: &str) -> bool {
    let mut chars = id.chars();
    id.chars().count() <= 128
        && chars
            .next()
            .is_some_and(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '-'))
        && chars.all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '-' | '.'))
}

fn valid_model_fields(patch: &ModelSelectionPatch) -> bool {
    patch
        .provider
        .as_deref()
        .is_none_or(|v| valid_length(v, 1, 64))
        && patch
            .model
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 128))
        && patch
            .effort
            .as_deref()
            .is_none_or(|v| matches!(v, "" | "low" | "medium" | "high" | "xhigh" | "max"))
}

pub(crate) fn validate_send(input: &SendChatInput) -> Result<(), CoreError> {
    let message = &input.message;
    if !valid_chat(&input.chat_id)
        || !valid_length(&input.channel, 1, 64)
        || !input
            .external_thread_id
            .as_deref()
            .is_none_or(|v| valid_length(v, 1, 256))
        || !valid_length(&message.client_msg_id, 1, 128)
        || !valid_length(&message.text, 1, 64_000)
        || !message
            .scope_space_id
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 256))
        || !message
            .scope_repo
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 256))
        || message.context_refs.len() > 32
        || !message.context_refs.iter().all(valid_context_ref)
        || !valid_model_fields(&message.model_selection)
    {
        return Err(CoreError::InvalidInput(
            "Invalid chat message fields".into(),
        ));
    }
    Ok(())
}

fn valid_context_ref(reference: &ContextRef) -> bool {
    valid_length(&reference.id, 1, 256)
        && reference
            .label
            .as_deref()
            .is_none_or(|v| valid_length(v, 1, 256))
        && reference
            .cwd
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 1024))
        && reference
            .branch
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 256))
}

pub(crate) fn validate_cancel(
    chat_id: Option<&str>,
    turn_id: Option<&str>,
) -> Result<(), CoreError> {
    if !chat_id.is_none_or(valid_chat) || !turn_id.is_none_or(valid_chat) {
        return Err(CoreError::InvalidInput("Invalid chat_id or turn_id".into()));
    }
    Ok(())
}

pub(crate) fn validate_correction(input: &CorrectionRequest) -> Result<(), CoreError> {
    if !input.chat_id.as_deref().is_none_or(valid_chat)
        || !input.turn_id.as_deref().is_none_or(valid_chat)
        || !input.message_id.as_deref().is_none_or(valid_chat)
        || !valid_length(&input.quoted_text, 1, 16_000)
        || !input
            .note
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 8_000))
        || !input
            .repo_slug
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 256))
    {
        return Err(CoreError::InvalidInput("Invalid correction fields".into()));
    }
    Ok(())
}

fn limit(value: Option<usize>, default: usize, max: usize) -> ApiResult<usize> {
    let value = value.unwrap_or(default);
    if (1..=max).contains(&value) {
        Ok(value)
    } else {
        Err(ApiError::invalid_query("limit"))
    }
}

fn parse_strict_positive_limit(
    raw: Option<&str>,
    default: usize,
    max: usize,
) -> ApiResult<usize> {
    let Some(raw) = raw else {
        return Ok(default);
    };
    let mut bytes = raw.bytes();
    let first_ok = bytes.next().is_some_and(|b| (b'1'..=b'9').contains(&b));
    let rest_ok = bytes.all(|b| b.is_ascii_digit());
    if !first_ok || !rest_ok {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_query"));
    }
    match raw.parse::<usize>() {
        Ok(value) if (1..=max).contains(&value) => Ok(value),
        _ => Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_query")),
    }
}

async fn health(State(state): State<ServerState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        pid: Some(std::process::id()),
        generation: Some(state.generation()),
        channel: Some(CHANNEL.into()),
    })
}

async fn chat_send(
    State(state): State<ServerState>,
    Payload(input): Payload<SendChatInput>,
) -> ApiResult<(StatusCode, Json<SendChatResponse>)> {
    validate_send(&input)?;
    if state.threads().is_stopping(&input.chat_id) {
        return Err(ApiError::new(StatusCode::CONFLICT, "thread_stopping"));
    }
    let response = state.core().enqueue_turn(input).await?;
    let status = if response.duplicate == Some(true) {
        StatusCode::OK
    } else {
        StatusCode::ACCEPTED
    };
    Ok((status, Json(response)))
}

async fn chat_cancel(
    State(state): State<ServerState>,
    Payload(input): Payload<CancelChatRequest>,
) -> ApiResult<Json<CancelChatResponse>> {
    let chat_id = Some(input.chat_id.as_str());
    let turn_id = input.turn_id.as_deref();
    validate_cancel(chat_id, turn_id)?;
    let (_, response) = state.core().cancel_turn(chat_id, turn_id, None).await?;
    Ok(Json(response))
}

#[derive(Deserialize)]
struct EventQuery {
    chat_id: Option<String>,
    #[serde(default)]
    after_seq: u64,
    limit: Option<usize>,
}

async fn chat_events(
    State(state): State<ServerState>,
    Params(query): Params<EventQuery>,
) -> ApiResult<Json<EventsPage>> {
    let chat_id = query.chat_id.as_deref();
    if !chat_id.is_none_or(valid_chat) || !valid_cursor(query.after_seq) {
        return Err(ApiError::invalid_query("chat_id or after_seq"));
    }
    let limit = limit(query.limit, 200, 1000)?;
    Ok(Json(
        state
            .core()
            .list_events(chat_id, query.after_seq, limit)
            .await?,
    ))
}

#[derive(Deserialize)]
struct TurnsQuery {
    chat_id: String,
    limit: Option<String>,
}

async fn chat_turns(
    State(state): State<ServerState>,
    Params(query): Params<TurnsQuery>,
) -> ApiResult<Json<ChatTurnsResponse>> {
    if !valid_strict_chat_id(&query.chat_id) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_query"));
    }
    let limit = parse_strict_positive_limit(query.limit.as_deref(), 6, 100)?;
    Ok(Json(
        state
            .core()
            .read_turn_snapshot(&query.chat_id, limit)
            .await
            .map_err(compact_api_error)?,
    ))
}

async fn chat_ensure(
    State(state): State<ServerState>,
    Payload(input): Payload<ChatEnsureRequest>,
) -> ApiResult<Json<ChatEnsureResponse>> {
    if !valid_strict_chat_id(&input.chat_id)
        || !input.bot_id.as_deref().is_none_or(valid_bot)
        || !input
            .scope_repo
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 256))
    {
        return Err(CoreError::InvalidInput("Invalid chat fields".into()).into());
    }
    let response = state.core().ensure_chat(input).await?;
    state.warm_chat(response.chat_id.clone());
    Ok(Json(response))
}

async fn chat_clear(
    State(state): State<ServerState>,
    body: Bytes,
) -> ApiResult<Json<ChatClearResponse>> {
    let input: ChatClearRequest = if body
        .iter()
        .all(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c))
    {
        ChatClearRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload"))?
    };
    if !input.chat_id.as_deref().is_none_or(valid_strict_chat_id) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload"));
    }
    let chat_id = input.chat_id.as_deref().unwrap_or(DEFAULT_CHAT);
    let response = state
        .core()
        .clear_chat_context(chat_id)
        .await
        .map_err(compact_api_error)?;
    Ok(Json(response))
}

#[derive(Deserialize)]
struct ThreadsQuery {
    chat_id: Option<String>,
    bot_id: Option<String>,
    include_archived: Option<String>,
}

async fn chat_threads(
    State(state): State<ServerState>,
    Params(query): Params<ThreadsQuery>,
) -> ApiResult<Json<ChatThreadsResponse>> {
    if !query.chat_id.as_deref().is_none_or(valid_strict_chat_id) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_query"));
    }
    let bot_id = query
        .bot_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("main");
    if !valid_bot(bot_id) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_query"));
    }
    let include_archived = match query.include_archived.as_deref().map(str::trim) {
        None | Some("") | Some("0") | Some("false") => false,
        Some("1") | Some("true") => true,
        Some(_) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_query")),
    };
    Ok(Json(
        state
            .core()
            .list_chats(bot_id, include_archived)
            .await
            .map_err(compact_api_error)?,
    ))
}

#[derive(Deserialize)]
struct ApprovalsQuery {
    chat_id: Option<String>,
}

async fn chat_approvals(
    State(state): State<ServerState>,
    Params(query): Params<ApprovalsQuery>,
) -> ApiResult<Json<ChatApprovalsResponse>> {
    let chat_id = query
        .chat_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::invalid_query("chat_id"))?;
    if !valid_scope_id(chat_id) {
        return Err(ApiError::invalid_query("chat_id"));
    }
    Ok(Json(state.core().get_approvals(chat_id).await?))
}

async fn decide_chat_approval(
    State(state): State<ServerState>,
    Payload(input): Payload<DecideApprovalRequest>,
) -> ApiResult<Json<DecideApprovalResponse>> {
    if input.chat_id.trim().is_empty()
        || !valid_scope_id(input.chat_id.trim())
        || input.approval_id.trim().is_empty()
    {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload"));
    }
    Ok(Json(state.core().decide_approval(input).await?))
}

#[derive(Deserialize)]
struct PermissionsQuery {
    bot_id: Option<String>,
}

async fn get_permissions(
    State(state): State<ServerState>,
    Params(query): Params<PermissionsQuery>,
) -> ApiResult<Json<PermissionsResponse>> {
    let bot_id = query
        .bot_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if !bot_id.is_none_or(valid_bot) {
        return Err(ApiError::invalid_query("bot_id"));
    }
    Ok(Json(state.core().get_permissions(bot_id).await?))
}

async fn set_permission_mode(
    State(state): State<ServerState>,
    Payload(input): Payload<SetPermissionModeRequest>,
) -> ApiResult<Json<PermissionsResponse>> {
    let bot_id = input
        .bot_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if !bot_id.is_none_or(valid_bot) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload"));
    }
    Ok(Json(state.core().set_permission_mode(input).await?))
}

#[derive(Deserialize)]
struct ModelQuery {
    source_chat_id: Option<String>,
    bot_id: Option<String>,
}

async fn models(
    State(state): State<ServerState>,
    Params(query): Params<ModelQuery>,
) -> ApiResult<Json<Value>> {
    let bot_id = query.bot_id.as_deref().filter(|id| !id.is_empty());
    let source_chat_id = query.source_chat_id.as_deref();
    if !bot_id.is_none_or(valid_bot) || !source_chat_id.is_none_or(valid_scope_id) {
        return Err(ApiError::invalid_query("model scope"));
    }
    let (bot_id, catalog) = state.core().model_catalog(source_chat_id, bot_id).await?;
    #[derive(serde::Serialize)]
    struct CatalogResponse {
        ok: bool,
        bot_id: String,
        #[serde(flatten)]
        catalog: herdr_bot_protocol::ModelCatalog,
    }
    let response = serde_json::to_value(CatalogResponse {
        ok: true,
        bot_id,
        catalog,
    })
    .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error"))?;
    Ok(Json(response))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelSelectBody {
    patch: Option<ModelSelectionPatch>,
    provider: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    source_chat_id: Option<String>,
    bot_id: Option<String>,
}

async fn select_model(
    State(state): State<ServerState>,
    Payload(input): Payload<ModelSelectBody>,
) -> ApiResult<Json<SelectModelResponse>> {
    let empty = |patch: &ModelSelectionPatch| {
        patch.provider.is_none() && patch.model.is_none() && patch.effort.is_none()
    };
    let flat = ModelSelectionPatch {
        provider: input.provider,
        model: input.model,
        effort: input.effort,
    };
    if input.patch.is_some() && !empty(&flat) {
        return Err(
            CoreError::InvalidInput("Provide a patch or top-level model fields".into()).into(),
        );
    }
    let patch = input.patch.unwrap_or(flat);
    if empty(&patch)
        || !valid_model_fields(&patch)
        || !input.bot_id.as_deref().is_none_or(valid_bot)
        || !input.source_chat_id.as_deref().is_none_or(valid_scope_id)
    {
        return Err(CoreError::InvalidInput("Invalid model selection".into()).into());
    }
    let request = SelectModelRequest {
        patch,
        source_chat_id: input.source_chat_id,
        bot_id: input.bot_id,
    };
    let subscribers = state.subscribed_chat_ids();
    Ok(Json(
        state.core().select_model(request, &subscribers).await?,
    ))
}

#[derive(Deserialize)]
struct RepoQuery {
    repo_scope: Option<String>,
    repo: Option<String>,
    closed_limit: Option<String>,
}

impl RepoQuery {
    fn scope(&self) -> Option<&str> {
        self.repo_scope
            .as_deref()
            .or(self.repo.as_deref())
            .filter(|v| !v.is_empty())
    }
}

async fn orca_board(
    State(state): State<ServerState>,
    Params(query): Params<RepoQuery>,
) -> ApiResult<Json<OrcaBoardResponse>> {
    let closed_limit = query
        .closed_limit
        .as_deref()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(5)
        .min(200);
    Ok(Json(
        state.core().orca_board(query.scope(), closed_limit).await?,
    ))
}

async fn orca_item_action(
    State(state): State<ServerState>,
    Payload(input): Payload<OrcaItemActionInput>,
) -> ApiResult<Json<OrcaItemActionResponse>> {
    if input.request.item_id.is_empty()
        || !matches!(
            input.request.action.as_str(),
            "approve" | "adopt" | "start" | "defer" | "close" | "cancel"
        )
        || input
            .expected_version
            .is_some_and(|v| v == 0 || !valid_cursor(v))
        || !input
            .request
            .choice
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 200))
        || !input
            .note
            .as_deref()
            .is_none_or(|v| valid_length(v, 0, 1000))
    {
        return Err(CoreError::InvalidInput("Invalid board action fields".into()).into());
    }
    let item_id = input.request.item_id.clone();
    let action = input.request.action.clone();
    let choice = input.request.choice.clone();
    let note = input.note.clone();
    let response = state.core().orca_item_action(input).await?;
    let status = response.status.as_deref().unwrap_or("");
    worker_http::spawn_board_item_notify(
        &state,
        &item_id,
        &action,
        status,
        choice.as_deref(),
        note.as_deref(),
    );
    Ok(Json(response))
}

async fn stats(
    State(state): State<ServerState>,
    Params(query): Params<RepoQuery>,
) -> ApiResult<Json<StatsResponse>> {
    Ok(Json(state.core().stats(query.scope()).await?))
}

async fn summary(
    State(state): State<ServerState>,
    Params(query): Params<RepoQuery>,
) -> ApiResult<Json<SummaryResponse>> {
    Ok(Json(state.core().summary(query.scope()).await?))
}

#[derive(Deserialize)]
struct MemoryQuery {
    repo_slug: String,
    #[serde(default)]
    query: String,
    limit: Option<usize>,
    bot_id: Option<String>,
}

async fn memory_recall(
    State(state): State<ServerState>,
    Params(query): Params<MemoryQuery>,
) -> ApiResult<Json<MemoryRecallResponse>> {
    let bot_id = query.bot_id.as_deref();
    if !valid_length(&query.repo_slug, 1, 256)
        || !valid_length(&query.query, 0, 2048)
        || !bot_id.is_none_or(valid_bot)
    {
        return Err(ApiError::invalid_query("memory scope or query"));
    }
    let limit = limit(query.limit, 8, 50)?;
    Ok(Json(
        state
            .core()
            .memory_recall(&query.repo_slug, &query.query, limit, bot_id)
            .await?,
    ))
}

#[derive(Deserialize)]
struct RunsQuery {
    run_id: Option<String>,
    bot_id: Option<String>,
    status: Option<String>,
    limit: Option<usize>,
}

async fn list_runs(
    State(state): State<ServerState>,
    Params(query): Params<RunsQuery>,
) -> ApiResult<Json<Value>> {
    let run_id = query.run_id.as_deref();
    let bot_id = query.bot_id.as_deref();
    let status = query.status.as_deref();
    if !run_id.is_none_or(valid_scope_id)
        || !bot_id.is_none_or(valid_bot)
        || !status.is_none_or(|v| {
            matches!(
                v,
                "open"
                    | "running"
                    | "synthesizing"
                    | "completed"
                    | "partial"
                    | "failed"
                    | "canceled"
            )
        })
    {
        return Err(ApiError::invalid_query("run filter"));
    }
    let limit = limit(query.limit, 20, 100)?;
    let result = state
        .core()
        .list_runs(run_id, bot_id, status, limit)
        .await?;
    if run_id.is_some() {
        let run = result
            .run
            .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "run_not_found"))?;
        Ok(Json(json!({ "ok": true, "run": run })))
    } else {
        Ok(Json(json!({ "ok": true, "runs": result.runs })))
    }
}

async fn correction(
    State(state): State<ServerState>,
    Payload(mut input): Payload<CorrectionRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    validate_correction(&input)?;
    input.chat_id.get_or_insert_with(|| DEFAULT_CHAT.into());
    let correction = state.core().save_correction(input).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "ok": true, "correction": correction })),
    ))
}
