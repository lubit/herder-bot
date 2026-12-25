use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use herdr_bot_core::CoreError;
use herdr_bot_protocol::{
    OrcaItemActionInput, OrcaItemActionRequest, ProjectsSyncRequest, ProjectsSyncResponse,
    ProposalAction, ProposalActionRequest, ProposalActionResponse, ProposalActionResult,
    RunAnswerRequest, RunAnswerResponse, RunCancelRequest, RunCancelResponse, ThreadCloseRequest,
    ThreadCloseResponse, ThreadOpenRequest, ThreadOpenResponse, ThreadStopRequest,
    ThreadStopResponse, WorkerDispatchResponse, WorkerKeepRequest, WorkerKeepResponse,
};
use herdr_bot_worker::WorkerError;
use herdr_bot_worker::control_plane::WorkerDispatchInput;
use rusqlite::{OptionalExtension, params};
use serde_json::{Map, Value, json};

use crate::http::{ApiError, ApiResult, Payload};
use crate::server::ServerState;
use crate::threads::ThreadError;

pub(crate) fn map_worker_error(error: WorkerError, fallback_internal_code: &'static str) -> ApiError {
    match error {
        WorkerError::Core(core_err) => ApiError::from(core_err),
        WorkerError::InvalidInput(msg) => {
            ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload").with_message(msg.into())
        }
        WorkerError::InvalidAnswer => ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "invalid_answer")
            .with_message("Answer does not match allowed choices or text policy".into()),
        WorkerError::NotFound(code) => {
            let known = matches!(
                code,
                "run_not_found" | "question_not_found" | "dispatch_not_found" | "not_found"
            );
            let err_code = if known { code } else { "not_found" };
            ApiError::new(StatusCode::NOT_FOUND, err_code)
        }
        WorkerError::Conflict(detail) => {
            let code = if detail == "already_settled" {
                "already_settled"
            } else {
                "conflict"
            };
            ApiError::new(StatusCode::CONFLICT, code).with_message(detail.into())
        }
        WorkerError::VersionConflict { status, version } => {
            let mut extra = Map::new();
            extra.insert("current".into(), json!({ "status": status, "version": version }));
            ApiError::new(StatusCode::CONFLICT, "version_conflict").with_extra(extra)
        }
        WorkerError::Unavailable(msg) => {
            ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "unavailable").with_message(msg.into())
        }
        WorkerError::Hc(err) => {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, fallback_internal_code)
                .with_message(err.to_string())
        }
        WorkerError::Io(err) => {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, fallback_internal_code)
                .with_message(err.to_string())
        }
        WorkerError::Json(err) => {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, fallback_internal_code)
                .with_message(err.to_string())
        }
        WorkerError::Sqlite(err) => {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, fallback_internal_code)
                .with_message(err.to_string())
        }
        WorkerError::File(err) => {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, fallback_internal_code)
                .with_message(err.to_string())
        }
    }
}

fn map_thread_error(error: ThreadError) -> ApiError {
    match error {
        ThreadError::InvalidInput(msg) => {
            ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload").with_message(msg.into())
        }
        ThreadError::CannotArchiveHomeChat => {
            ApiError::new(StatusCode::BAD_REQUEST, "cannot_archive_home_chat")
                .with_message("Home Chat cannot be archived".into())
        }
        ThreadError::BotMismatch { .. } => {
            ApiError::new(StatusCode::CONFLICT, "bot_mismatch").with_message(error.to_string())
        }
        ThreadError::Core(core_err) => ApiError::from(core_err),
        ThreadError::OperationFailed(msg) => {
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "thread_operation_failed")
                .with_message(msg)
        }
    }
}

pub(crate) async fn worker_dispatch(
    State(state): State<ServerState>,
    Payload(input): Payload<WorkerDispatchInput>,
) -> ApiResult<Json<WorkerDispatchResponse>> {
    let response = state
        .control_plane()
        .dispatch_worker(input, None)
        .await
        .map_err(|err| map_worker_error(err, "dispatch_failed"))?;
    Ok(Json(response))
}

fn keep_error_to_api(error: WorkerError, req: &WorkerKeepRequest) -> ApiError {
    match error {
        WorkerError::NotFound(detail) => {
            let mut extra = Map::new();
            extra.insert("reason".into(), Value::String(detail.into()));
            extra.insert("terminal_id".into(), Value::String(req.terminal_id.clone()));
            extra.insert(
                "work_id".into(),
                req.work_id
                    .clone()
                    .map_or(Value::Null, Value::String),
            );
            extra.insert("updated".into(), json!(0));
            ApiError::new(StatusCode::NOT_FOUND, "keep_failed").with_extra(extra)
        }
        WorkerError::Conflict(detail) => {
            let mut extra = Map::new();
            extra.insert("reason".into(), Value::String(detail.into()));
            extra.insert("terminal_id".into(), Value::String(req.terminal_id.clone()));
            extra.insert(
                "work_id".into(),
                req.work_id
                    .clone()
                    .map_or(Value::Null, Value::String),
            );
            extra.insert("updated".into(), json!(0));
            ApiError::new(StatusCode::CONFLICT, "keep_failed").with_extra(extra)
        }
        other => map_worker_error(other, "keep_failed"),
    }
}

pub(crate) async fn worker_keep(
    State(state): State<ServerState>,
    Payload(req): Payload<WorkerKeepRequest>,
) -> ApiResult<Json<WorkerKeepResponse>> {
    if req.terminal_id.trim().is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload"));
    }
    let response = state
        .control_plane()
        .keep_worker(&req)
        .await
        .map_err(|err| keep_error_to_api(err, &req))?;
    state.core().notify_wakeups();
    Ok(Json(response))
}

pub(crate) async fn runs_answer(
    State(state): State<ServerState>,
    Payload(req): Payload<RunAnswerRequest>,
) -> ApiResult<Json<RunAnswerResponse>> {
    if req.question_id.trim().is_empty() || req.version == 0 {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload"));
    }
    let response = state
        .control_plane()
        .answer_question(&req, "human")
        .await
        .map_err(|err| match err {
            WorkerError::NotFound(_) => {
                let mut extra = Map::new();
                extra.insert("question_id".into(), Value::String(req.question_id.clone()));
                ApiError::new(StatusCode::NOT_FOUND, "question_not_found").with_extra(extra)
            }
            other => map_worker_error(other, "answer_failed"),
        })?;
    state.core().notify_wakeups();
    Ok(Json(response))
}

pub(crate) async fn runs_cancel(
    State(state): State<ServerState>,
    Payload(req): Payload<RunCancelRequest>,
) -> ApiResult<Json<RunCancelResponse>> {
    let response = state
        .control_plane()
        .cancel(&req, None)
        .await
        .map_err(|err| map_worker_error(err, "cancel_failed"))?;
    state.core().notify_wakeups();
    Ok(Json(response))
}

pub(crate) async fn threads_open(
    State(state): State<ServerState>,
    Payload(req): Payload<ThreadOpenRequest>,
) -> ApiResult<Json<ThreadOpenResponse>> {
    let response = state
        .threads()
        .open_thread(req)
        .await
        .map_err(map_thread_error)?;
    Ok(Json(response))
}

pub(crate) async fn threads_stop(
    State(state): State<ServerState>,
    Payload(req): Payload<ThreadStopRequest>,
) -> ApiResult<Json<ThreadStopResponse>> {
    let response = state
        .threads()
        .stop_thread(req)
        .await
        .map_err(map_thread_error)?;
    Ok(Json(response))
}

pub(crate) async fn threads_close(
    State(state): State<ServerState>,
    Payload(req): Payload<ThreadCloseRequest>,
) -> ApiResult<Json<ThreadCloseResponse>> {
    let response = state
        .threads()
        .close_thread(req)
        .await
        .map_err(map_thread_error)?;
    Ok(Json(response))
}

pub(crate) async fn projects_sync(
    State(state): State<ServerState>,
    Payload(req): Payload<ProjectsSyncRequest>,
) -> ApiResult<Json<ProjectsSyncResponse>> {
    let response = state
        .threads()
        .sync_projects(req)
        .map_err(map_thread_error)?;
    Ok(Json(response))
}

fn is_skill_proposal(state: &ServerState, proposal_id: &str) -> Result<bool, CoreError> {
    state.core().db().with_conn(|conn| {
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM bot_items WHERE item_id = ?1 AND kind = 'skill_proposal'",
                params![proposal_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| CoreError::Internal(format!("proposal lookup error: {e}")))?;
        Ok(found.is_some())
    })
}

pub(crate) fn spawn_board_item_notify(
    state: &ServerState,
    item_id: &str,
    action: &str,
    status: &str,
    choice: Option<&str>,
    note: Option<&str>,
) {
    if action == "start" {
        return;
    }
    let meta = state.core().db().with_conn(|conn| {
        conn.query_row(
            "SELECT rowid, chat_id, title FROM bot_items WHERE item_id = ?1",
            params![item_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| CoreError::Internal(format!("board item notify lookup error: {e}")))
    });
    let Ok(Some((rowid, Some(chat_id), title))) = meta else {
        return;
    };
    let mut parts = vec![format!("[Herdr board] Item #{rowid} {action} → {status}: {title}")];
    if let Some(c) = choice.filter(|s| !s.is_empty()) {
        parts.push(format!("Choice: {c}"));
    }
    if let Some(n) = note.filter(|s| !s.is_empty()) {
        parts.push(format!("Note: {n}"));
    }
    let message = parts.join(" ");
    let threads = state.threads().clone();
    tokio::spawn(async move {
        let _ = threads.notify(&chat_id, &message).await;
    });
}

pub(crate) async fn execute_proposal_action(
    state: &ServerState,
    req: ProposalActionRequest,
) -> ApiResult<ProposalActionResult> {
    let id = req.proposal_id.trim();
    if id.is_empty()
        || id.encode_utf16().count() > 256
        || req
            .edited_content
            .as_deref()
            .is_some_and(|c| c.encode_utf16().count() > 32_000)
    {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "invalid_payload"));
    }
    if is_skill_proposal(state, id)? {
        let mapped_action = match req.action {
            ProposalAction::Ignore => "cancel",
            ProposalAction::Edit => "defer",
            ProposalAction::Adopt => "adopt",
        };
        let note: Option<String> = req
            .edited_content
            .as_deref()
            .map(|s| s.chars().take(1000).collect());
        let res = state
            .core()
            .orca_item_action(OrcaItemActionInput {
                request: OrcaItemActionRequest {
                    item_id: id.to_string(),
                    action: mapped_action.to_string(),
                    choice: None,
                },
                expected_version: None,
                note: note.clone(),
            })
            .await?;
        let next_status = res.status.as_deref().unwrap_or("");
        spawn_board_item_notify(state, id, mapped_action, next_status, None, note.as_deref());
    }
    Ok(ProposalActionResult {
        proposal_id: id.to_string(),
        action: req.action,
        accepted: req.action != ProposalAction::Ignore,
    })
}

pub(crate) async fn proposals_action(
    State(state): State<ServerState>,
    Payload(req): Payload<ProposalActionRequest>,
) -> ApiResult<Json<ProposalActionResponse>> {
    let result = execute_proposal_action(&state, req).await?;
    Ok(Json(ProposalActionResponse {
        ok: true,
        result: Some(result),
        error: None,
    }))
}

pub(crate) async fn keep_worker_ws(
    state: &ServerState,
    terminal_id: String,
    work_id: Option<String>,
) -> Result<Value, Value> {
    let req = WorkerKeepRequest {
        terminal_id,
        work_id,
    };
    if req.terminal_id.trim().is_empty() {
        return Err(json!({ "type": "error", "code": "invalid_payload" }));
    }
    match state.control_plane().keep_worker(&req).await {
        Ok(res) => {
            state.core().notify_wakeups();
            Ok(json!({
                "type": "worker_keep_ok",
                "terminal_id": res.terminal_id,
                "work_id": res.work_id,
                "human_kept": res.human_kept,
                "updated": res.updated,
                "dispatch_status": res.dispatch_status,
            }))
        }
        Err(err) => {
            let reason = match &err {
                WorkerError::NotFound(detail) | WorkerError::Conflict(detail) => (*detail).to_string(),
                other => other.to_string(),
            };
            Err(json!({ "type": "error", "code": "keep_failed", "reason": reason }))
        }
    }
}

pub(crate) async fn proposal_action_ws(
    state: &ServerState,
    proposal_id: String,
    action: ProposalAction,
    edited_content: Option<String>,
) -> Result<Value, Value> {
    match execute_proposal_action(
        state,
        ProposalActionRequest {
            proposal_id,
            action,
            edited_content,
        },
    )
    .await
    {
        Ok(result) => Ok(json!({
            "type": "proposal_action_ok",
            "proposal_id": result.proposal_id,
            "action": result.action,
            "accepted": result.accepted,
        })),
        Err(api_err) => {
            let mut detail = json!({ "ok": false, "error": api_err.code });
            if let Some(msg) = api_err.message {
                detail["message"] = Value::String(msg);
            }
            Err(json!({
                "type": "error",
                "code": "proposal_action_failed",
                "detail": detail,
            }))
        }
    }
}
