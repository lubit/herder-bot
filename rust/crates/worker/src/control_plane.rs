use herdr_bot_core::{CoreError, ensure_chat_in};
use herdr_bot_protocol::{
    ListRunsResponse, RunAnswerRequest, RunAnswerResponse, RunCancelRequest, RunCancelResponse,
    RunSnapshotView, WorkerDispatchRequest, WorkerDispatchResponse, WorkerKeepRequest,
    WorkerKeepResponse,
};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::dispatch_record::rows;
use crate::dispatcher::{WorkerAction, WorkerDispatcher};
use crate::launch::WorkerTask;
use crate::protocol::{normalize_choices, utf16_len};
use crate::run_store::{RunDispatchRequest, RunStore, assert_can_orchestrate, chat_params, validate_repo};
use crate::{WorkerAgent, WorkerError, WorkerResult, trim_text, valid_id};

/// The caller supplies Bot and turn identity from its authenticated context.
#[derive(Debug, Clone, Copy)]
pub struct OrchestrationOrigin<'a> {
    pub chat_id: &'a str,
    pub bot_id: Option<&'a str>,
    pub turn_id: Option<&'a str>,
    pub turn_kind: Option<&'a str>,
}

impl OrchestrationOrigin<'_> {
    fn check(self) -> WorkerResult<()> {
        if self.turn_kind == Some("run_summary") {
            return Err(CoreError::Forbidden("Orchestration tools are disabled during a run_summary turn".into()).into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct WorkerDispatchInput {
    #[serde(flatten)]
    pub request: WorkerDispatchRequest,
    #[serde(default)]
    pub external_id: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
}

impl From<WorkerDispatchRequest> for WorkerDispatchInput {
    fn from(request: WorkerDispatchRequest) -> Self {
        Self { request, external_id: None, space_id: None }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoardItemKind { Task, Approval, PromotionGate }

impl BoardItemKind {
    fn as_str(self) -> &'static str {
        match self { Self::Task => "task", Self::Approval => "approval", Self::PromotionGate => "promotion_gate" }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoardItemStatus { Working, Waiting, NeedsYou, Done, Canceled }

impl BoardItemStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Working => "working", Self::Waiting => "waiting", Self::NeedsYou => "needs_you",
            Self::Done => "done", Self::Canceled => "canceled",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct BoardUpsertRequest {
    pub item_id: Option<String>,
    pub chat_id: Option<String>,
    pub kind: BoardItemKind,
    pub status: BoardItemStatus,
    pub title: String,
    pub summary: Option<String>,
    pub choices: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BoardUpsertResponse {
    pub ok: bool,
    pub item_id: String,
    pub chat_id: Option<String>,
    pub status: BoardItemStatus,
    pub version: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct WorkerStatusQuery {
    pub work_id: Option<String>,
    pub chat_id: Option<String>,
    pub limit: usize,
}

impl Default for WorkerStatusQuery {
    fn default() -> Self { Self { work_id: None, chat_id: None, limit: 20 } }
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkerStatusResponse {
    pub workers: Vec<WorkerStatus>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkerStatus {
    pub work_id: String,
    pub chat_id: Option<String>,
    pub terminal_id: Option<String>,
    pub branch: String,
    pub status: String,
    pub human_kept: u8,
    pub reply_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkerStopResponse {
    pub ok: bool,
    pub work_id: String,
    pub stopped: bool,
    #[serde(flatten)]
    pub action: WorkerAction,
}

#[derive(Clone)]
pub struct WorkerControlPlane {
    dispatcher: WorkerDispatcher,
}

impl WorkerControlPlane {
    pub fn new(dispatcher: WorkerDispatcher) -> Self { Self { dispatcher } }

    pub fn store(&self) -> &RunStore { self.dispatcher.store() }

    pub fn board_upsert(&self, mut request: BoardUpsertRequest) -> WorkerResult<BoardUpsertResponse> {
        let title = trim_text(&request.title, 256)?;
        if request.item_id.as_deref().is_some_and(|id| !valid_id(id))
            || request.chat_id.as_deref().is_some_and(|id| !valid_id(id))
            || request.summary.as_deref().is_some_and(|text| utf16_len(text) > 32_000)
            || !normalize_choices(request.choices.as_mut()) {
            return Err(WorkerError::InvalidInput("Invalid Board item"));
        }
        let store = self.store();
        let item_id = request.item_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let mut payload = json!({});
        if let Some(summary) = request.summary { payload["summary"] = json!(store.clean(&summary)); }
        if let Some(choices) = request.choices {
            payload["choices"] = json!(choices.iter().map(|choice| store.clean(choice)).collect::<Vec<_>>());
        }
        store.immediate(|tx| {
            if let Some(chat_id) = &request.chat_id {
                ensure_chat_in(tx, &chat_params(chat_id, None), store.secrets())?;
            }
            let (chat_id, version) = tx.query_row(
                "INSERT INTO bot_items (item_id, chat_id, kind, status, title, payload_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
                 ON CONFLICT(item_id) DO UPDATE SET chat_id = COALESCE(excluded.chat_id, bot_items.chat_id),
                     kind = excluded.kind, status = excluded.status, title = excluded.title,
                     payload_json = json_patch(bot_items.payload_json, excluded.payload_json),
                     version = bot_items.version + 1, updated_at = excluded.updated_at
                 WHERE bot_items.kind <> 'skill_proposal' RETURNING chat_id, version",
                params![item_id, request.chat_id, request.kind.as_str(), request.status.as_str(),
                    store.clean(title), payload.to_string(), store.now()], |row| Ok((row.get(0)?, row.get(1)?)),
            ).optional()?.ok_or(WorkerError::Conflict("Skill proposals require a Board approval action"))?;
            Ok(BoardUpsertResponse { ok: true, item_id, chat_id, status: request.status, version })
        })
    }

    pub async fn dispatch_worker(
        &self, request: impl Into<WorkerDispatchInput>, origin: Option<OrchestrationOrigin<'_>>,
    ) -> WorkerResult<WorkerDispatchResponse> {
        let WorkerDispatchInput { request, external_id, space_id } = request.into();
        if let Some(origin) = origin { origin.check()?; }
        let chat_id = origin.map_or(request.chat_id.as_str(), |origin| origin.chat_id);
        if !valid_id(chat_id) || space_id.as_deref().is_some_and(|id| !valid_id(id))
            || external_id.as_deref().is_some_and(|id| !valid_id(id)) {
            return Err(WorkerError::InvalidInput("Invalid Worker dispatch identifiers"));
        }
        let agent = request.agent.as_deref().map(str::parse::<WorkerAgent>).transpose()?.unwrap_or_default();
        let title = trim_text(request.title.as_deref().unwrap_or("Worker"), 256)?;
        let task_spec = trim_text(&request.task_spec, 128_000)?;
        validate_repo(&request.repo_path)?;
        let store = self.store();
        let bot_id = store.immediate(|tx| {
            assert_can_orchestrate(tx, chat_id)?;
            let chat = ensure_chat_in(tx, &chat_params(chat_id, origin.and_then(|ctx| ctx.bot_id)), store.secrets())?;
            Ok(chat.bot_id)
        })?;
        let worker = self.dispatcher.dispatch(WorkerTask {
            chat_id: chat_id.into(), bot_id, external_id: external_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
            run_tag: None, attempt_id: Uuid::new_v4(), repo_path: request.repo_path, agent,
            title: title.into(), task_spec: task_spec.into(), space_id,
        }).await?;
        Ok(WorkerDispatchResponse {
            ok: true, work_id: worker.work_id, terminal_id: worker.terminal_id,
            branch: format!("bot/{}", worker.run_id),
            worktree_path: crate::worktree::path_text(&worker.worktree_path)?.into(),
        })
    }

    pub fn dispatch_run(
        &self, request: &RunDispatchRequest, origin: OrchestrationOrigin<'_>,
    ) -> WorkerResult<RunSnapshotView> {
        origin.check()?;
        self.store().create_run(request, origin.chat_id, origin.bot_id, origin.turn_id, 0)
    }

    pub fn run_status(&self, id: &str, bot_id: Option<&str>) -> WorkerResult<RunSnapshotView> {
        self.store().run_status(id, bot_id)
    }

    pub fn list_runs(
        &self, run_id: Option<&str>, bot_id: Option<&str>, status: Option<&str>, limit: usize,
    ) -> WorkerResult<ListRunsResponse> {
        self.store().list_runs(run_id, bot_id, status, limit)
    }

    pub async fn answer_question(&self, request: &RunAnswerRequest, answered_by: &str) -> WorkerResult<RunAnswerResponse> {
        let saved = self.store().answer_question(request, answered_by)?;
        // An unavailable terminal or file leaves delivery owed for the next supervisor tick.
        let _ = self.dispatcher.deliver_answer(&saved).await;
        let latest = self.store().get_question(&saved.question_id)?.unwrap_or(saved);
        let delivery = if latest.delivered_at.is_some() { "written" } else { "pending" };
        Ok(RunAnswerResponse { ok: true, question: Some(latest), delivery: Some(delivery.into()), ..Default::default() })
    }

    pub async fn cancel(&self, request: &RunCancelRequest, bot_scope: Option<&str>) -> WorkerResult<RunCancelResponse> {
        match request {
            RunCancelRequest::Run { run_id } => self.cancel_run(run_id, bot_scope).await,
            RunCancelRequest::Dispatch { dispatch_id } => self.cancel_dispatch(dispatch_id, bot_scope).await,
        }
    }

    pub async fn cancel_run(&self, id: &str, bot_scope: Option<&str>) -> WorkerResult<RunCancelResponse> {
        let (run, dispatches) = self.store().cancel_run(id, bot_scope)?;
        let mut taken_over = Vec::new();
        for dispatch in dispatches {
            match dispatch.status.as_str() {
                "taken_over" => taken_over.push(dispatch.dispatch_id),
                "canceled" => { let _ = self.dispatcher.stop_settled(&dispatch).await; }
                _ => {}
            }
        }
        let status = if taken_over.is_empty() { "canceled" } else { "taken_over" };
        Ok(RunCancelResponse { ok: true, status: Some(status.into()), run: Some(run),
            taken_over_dispatches: taken_over, ..Default::default() })
    }

    pub async fn cancel_dispatch(&self, id: &str, bot_scope: Option<&str>) -> WorkerResult<RunCancelResponse> {
        let dispatch = self.store().cancel_dispatch(id, bot_scope)?;
        let kept = dispatch.status == "taken_over";
        if !kept { let _ = self.dispatcher.stop_settled(&dispatch).await; }
        Ok(RunCancelResponse { ok: true, status: Some(dispatch.status.clone()), kept: Some(kept),
            dispatch: Some(dispatch), ..Default::default() })
    }

    pub async fn keep_worker(&self, input: &WorkerKeepRequest) -> WorkerResult<WorkerKeepResponse> {
        let id = self.store().read(|conn| crate::run_transitions::resolve_keep_target(
            conn, input.terminal_id.trim(), input.work_id.as_deref().map(str::trim),
        ));
        // Recheck inside the store's transaction if the terminal changed while taking the lock.
        let _guard = match id { Ok(id) => Some(self.dispatcher.lock_work(&id).await?), Err(_) => None };
        self.store().keep_worker(input)
    }

    pub fn worker_status(&self, query: &WorkerStatusQuery) -> WorkerResult<WorkerStatusResponse> {
        if !(1..=100).contains(&query.limit) || query.work_id.as_deref().is_some_and(|id| !valid_id(id))
            || query.chat_id.as_deref().is_some_and(|id| !valid_id(id)) {
            return Err(WorkerError::InvalidInput("Invalid Worker status query"));
        }
        let store = self.store();
        let mut workers = store.read(|conn| Ok(rows(conn,
            "SELECT w.work_id, COALESCE(a.chat_id, i.chat_id) AS chat_id, w.terminal_id,
                'bot/' || w.run_id AS branch,
                CASE WHEN w.closed_at IS NOT NULL OR w.current = 0 THEN COALESCE(a.close_status, 'closed')
                     WHEN a.reply_identity IS NOT NULL THEN COALESCE(i.status, 'done')
                     WHEN a.work_id IS NOT NULL AND w.terminal_id IS NULL THEN 'starting'
                     ELSE COALESCE(i.status, 'working') END AS status,
                w.human_kept, CASE WHEN a.reply_identity IS NOT NULL THEN json_extract(i.payload_json, '$.text') END
             FROM bot_work w LEFT JOIN bot_worker_attempts a USING(work_id) LEFT JOIN bot_items i ON i.item_id = w.work_id
             WHERE (?1 IS NULL OR w.work_id = ?1) AND (?2 IS NULL OR COALESCE(a.chat_id, i.chat_id) = ?2)
             ORDER BY (w.current = 1 AND w.closed_at IS NULL) DESC, COALESCE(w.closed_at, w.created_at) DESC, w.rowid DESC LIMIT ?3",
            params![query.work_id, query.chat_id, query.limit], |row| Ok(WorkerStatus {
                work_id: row.get(0)?, chat_id: row.get(1)?, terminal_id: row.get(2)?, branch: row.get(3)?,
                status: row.get(4)?, human_kept: row.get(5)?, reply_summary: row.get(6)?,
            }),
        )?))?;
        for worker in &mut workers {
            if let Some(summary) = &mut worker.reply_summary { *summary = store.clean(summary); }
        }
        Ok(WorkerStatusResponse { workers })
    }

    pub async fn stop_worker(&self, id: &str) -> WorkerResult<WorkerStopResponse> {
        let action = self.dispatcher.stop(id).await?;
        let stopped = action == WorkerAction::Ok;
        Ok(WorkerStopResponse { ok: stopped, work_id: id.into(), stopped, action })
    }
}
