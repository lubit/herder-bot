use std::path::PathBuf;
use std::sync::Arc;

use herdr_bot_core::{DbHandle, ensure_private_directory, now_ms};
use herdr_bot_protocol::{
    RunAnswerRequest, RunCancelRequest, WorkerDispatchRequest, WorkerKeepRequest,
    default_config_dir, default_state_dir, detect_live_endpoint,
};
use herdr_bot_worker::control_plane::{
    BoardItemKind, BoardItemStatus, BoardUpsertRequest, WorkerDispatchInput, WorkerStatusQuery,
};
use herdr_bot_worker::dispatcher::DispatcherOptions;
use herdr_bot_worker::reply::consume_worker_reply;
use herdr_bot_worker::run_store::RunStoreOptions;
use herdr_bot_worker::{CliHcClient, RunStore, WorkerControlPlane, WorkerDispatcher};
use serde_json::{Value, json};

use crate::flags::{parse_flags, resolve_path, write_json};

pub fn open_worker_stack() -> Result<(PathBuf, PathBuf, DbHandle, RunStore, WorkerDispatcher, WorkerControlPlane), String> {
    let state_dir = default_state_dir();
    let config_dir = default_config_dir();
    ensure_private_directory(&state_dir).map_err(|e| e.to_string())?;
    let db = DbHandle::open(&state_dir.join("botd.sqlite")).map_err(|e| e.to_string())?;
    let store = RunStore::new(db.clone(), RunStoreOptions::default());
    let mut opts = DispatcherOptions::new(state_dir.clone());
    opts.config_dir = Some(config_dir.clone());
    let dispatcher = WorkerDispatcher::new(store.clone(), Arc::new(CliHcClient::default()), opts);
    let controls = WorkerControlPlane::new(dispatcher.clone());
    Ok((state_dir, config_dir, db, store, dispatcher, controls))
}

pub fn run_board_command(args: &[String]) -> Result<i32, String> {
    if args.first().map(String::as_str) != Some("upsert") {
        return Err(
            "Usage: hc-bot board upsert --kind <kind> --status <status> --title <title> [--item-id <id>] [--chat <id>] [--summary <text>] [--choice <choice>]"
                .into(),
        );
    }
    let parsed = parse_flags(&args[1..]);
    let kind_raw = parsed
        .first("kind")
        .ok_or_else(|| "Missing --kind <task|approval|promotion_gate>".to_string())?;
    let kind = match kind_raw {
        "task" => BoardItemKind::Task,
        "approval" => BoardItemKind::Approval,
        "promotion_gate" => BoardItemKind::PromotionGate,
        other => return Err(format!("Invalid --kind '{other}'")),
    };
    let status_raw = parsed
        .first("status")
        .ok_or_else(|| "Missing --status <working|waiting|needs_you|done|canceled>".to_string())?;
    let status = match status_raw {
        "working" => BoardItemStatus::Working,
        "waiting" => BoardItemStatus::Waiting,
        "needs_you" => BoardItemStatus::NeedsYou,
        "done" => BoardItemStatus::Done,
        "canceled" => BoardItemStatus::Canceled,
        other => return Err(format!("Invalid --status '{other}'")),
    };
    let title = parsed
        .first("title")
        .ok_or_else(|| "Missing --title <title>".to_string())?
        .to_string();
    let choices = parsed.all("choice");

    let (_, _, _, _, _, controls) = open_worker_stack()?;
    let resp = controls
        .board_upsert(BoardUpsertRequest {
            item_id: parsed.first("item-id").map(str::to_string),
            chat_id: parsed.first("chat").map(str::to_string),
            kind,
            status,
            title,
            summary: parsed.first("summary").map(str::to_string),
            choices: (!choices.is_empty()).then_some(choices),
        })
        .map_err(|e| e.to_string())?;
    write_json(&resp);
    Ok(0)
}

pub async fn run_worker_command(args: &[String]) -> Result<i32, String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err("Usage: hc-bot worker <dispatch|status|stop|keep|reap|consume-reply>".into());
    };
    let parsed = parse_flags(&args[1..]);
    let (_, _, _, store, dispatcher, controls) = open_worker_stack()?;

    match sub {
        "dispatch" => {
            let repo_path = parsed.first("repo-path").ok_or_else(|| {
                "Usage: hc-bot worker dispatch --repo-path <path> --task \"<spec>\" [--chat <id>] [--agent <agent>] [--title <title>] [--external-id <id>]"
                    .to_string()
            })?;
            let task_spec = parsed
                .first("task")
                .map(str::to_string)
                .unwrap_or_else(|| parsed.positional.join(" "));
            if task_spec.trim().is_empty() {
                return Err(
                    "Usage: hc-bot worker dispatch --repo-path <path> --task \"<spec>\" [--chat <id>] [--agent <agent>] [--title <title>] [--external-id <id>]"
                        .into(),
                );
            }
            let abs_repo = resolve_path(repo_path)
                .to_str()
                .ok_or_else(|| "repo-path must be valid UTF-8".to_string())?
                .to_string();
            let resp = controls
                .dispatch_worker(
                    WorkerDispatchInput {
                        request: WorkerDispatchRequest {
                            chat_id: parsed.first("chat").unwrap_or("default").to_string(),
                            repo_path: abs_repo,
                            task_spec,
                            agent: parsed.first("agent").map(str::to_string),
                            title: parsed.first("title").map(str::to_string),
                        },
                        external_id: parsed.first("external-id").map(str::to_string),
                        space_id: parsed.first("space").map(str::to_string),
                    },
                    None,
                )
                .await
                .map_err(|e| e.to_string())?;
            write_json(&resp);
            Ok(0)
        }
        "status" => {
            let limit = match parsed.first("limit") {
                Some(raw) => raw
                    .parse::<usize>()
                    .map_err(|_| "Invalid --limit".to_string())?,
                None => 20,
            };
            let resp = controls
                .worker_status(&WorkerStatusQuery {
                    work_id: parsed.positional.first().cloned(),
                    chat_id: parsed.first("chat").map(str::to_string),
                    limit,
                })
                .map_err(|e| e.to_string())?;
            write_json(&resp);
            Ok(0)
        }
        "stop" => {
            let Some(work_id) = parsed.positional.first() else {
                return Err("Usage: hc-bot worker stop <work_id>".into());
            };
            let resp = controls.stop_worker(work_id).await.map_err(|e| e.to_string())?;
            write_json(&resp);
            Ok(if resp.ok { 0 } else { 1 })
        }
        "keep" => {
            let (Some(work_id), Some(terminal_id)) =
                (parsed.positional.first(), parsed.positional.get(1))
            else {
                return Err("Usage: hc-bot worker keep <work_id> <terminal_id>".into());
            };
            let resp = controls
                .keep_worker(&WorkerKeepRequest {
                    terminal_id: terminal_id.clone(),
                    work_id: Some(work_id.clone()),
                })
                .await
                .map_err(|e| e.to_string())?;
            let kept = resp.human_kept == Some(1);
            write_json(&json!({
                "ok": true,
                "work_id": work_id,
                "terminal_id": terminal_id,
                "kept": kept,
                "human_kept": if kept { 1 } else { 0 },
            }));
            Ok(0)
        }
        "reap" => {
            let ttl_ms: u64 = parsed
                .first("ttl-ms")
                .unwrap_or("300000")
                .parse()
                .map_err(|_| "Invalid --ttl-ms".to_string())?;
            if ttl_ms == 0 {
                return Err("--ttl-ms must be positive".into());
            }
            let reaped = dispatcher
                .reap_idle_workers(now_ms(), ttl_ms)
                .await
                .map_err(|e| e.to_string())?;
            write_json(&json!({ "ok": true, "reaped": reaped }));
            Ok(0)
        }
        "consume-reply" => {
            let (Some(work_id), Some(terminal_id)) =
                (parsed.positional.first(), parsed.positional.get(1))
            else {
                return Err("Usage: hc-bot worker consume-reply <work_id> <terminal_id>".into());
            };
            let reply = consume_worker_reply(&store, work_id, terminal_id)
                .map_err(|e| e.to_string())?;
            write_json(&json!({
                "ok": true,
                "work_id": work_id,
                "terminal_id": terminal_id,
                "reply": reply,
            }));
            Ok(0)
        }
        _ => Err("Usage: hc-bot worker <dispatch|status|stop|keep|reap|consume-reply>".into()),
    }
}

async fn post_daemon_json(
    port: u16,
    token: &str,
    path: &str,
    body: &impl serde::Serialize,
) -> Result<(bool, Value), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .post(format!("http://127.0.0.1:{port}{path}"))
        .bearer_auth(token)
        .json(body)
        .send()
        .await
        .map_err(|e| format!("Daemon request failed: {e}"))?;
    let ok = resp.status().is_success();
    let val: Value = resp
        .json()
        .await
        .unwrap_or_else(|_| json!({ "ok": ok }));
    Ok((ok, val))
}

pub async fn run_orchestration_command(args: &[String]) -> Result<i32, String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err("Usage: hc-bot run <status|answer|cancel>".into());
    };
    let parsed = parse_flags(&args[1..]);
    let (state_dir, _, _, store, _, controls) = open_worker_stack()?;

    match sub {
        "status" => {
            if let Some(run_id) = parsed.positional.first() {
                match controls.run_status(run_id, None) {
                    Ok(view) => {
                        write_json(&json!({ "ok": true, "run": view }));
                        return Ok(0);
                    }
                    Err(_) => {
                        write_json(&json!({ "ok": false, "error": "run_not_found", "run_id": run_id }));
                        return Ok(1);
                    }
                }
            }
            let status_raw = parsed.first("status");
            let limit: usize = parsed
                .first("limit")
                .unwrap_or("20")
                .parse()
                .map_err(|_| "Invalid --limit".to_string())?;
            if !(1..=100).contains(&limit) {
                return Err("--limit must be between 1 and 100".into());
            }
            let resp = controls
                .list_runs(None, parsed.first("bot"), status_raw, limit)
                .map_err(|e| e.to_string())?;
            write_json(&json!({ "ok": true, "runs": resp.runs }));
            Ok(0)
        }
        "answer" => {
            let target = parsed
                .positional
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let choice = parsed.first("choice").map(str::to_string);
            let text = parsed.first("text").map(str::to_string);
            if target.is_none() || choice.is_some() == text.is_some() {
                return Err(
                    "Usage: hc-bot run answer <Q#|question_id> (--choice \"<c>\" | --text \"<t>\") [--version <n>]"
                        .into(),
                );
            }
            let target = target.unwrap();
            let Some(question) = store.get_question(target).map_err(|e| e.to_string())? else {
                write_json(&json!({ "ok": false, "error": "question_not_found", "question_id": target }));
                return Ok(1);
            };
            let version = match parsed.first("version") {
                Some(raw) => raw
                    .parse::<u64>()
                    .ok()
                    .filter(|&v| v > 0)
                    .ok_or_else(|| "Invalid --version".to_string())?,
                None => question.version,
            };
            let req = RunAnswerRequest {
                question_id: question.question_id.clone(),
                version,
                choice,
                text,
            };
            if let Some(ep) = detect_live_endpoint(&state_dir).await {
                let (ok, body) =
                    post_daemon_json(ep.port, &ep.token, "/v1/orca/runs/answer", &req).await?;
                write_json(&body);
                return Ok(if ok { 0 } else { 1 });
            }
            match store.answer_question(&req, "human") {
                Ok(saved) => {
                    write_json(&json!({ "ok": true, "question": saved, "delivery": "pending" }));
                    Ok(0)
                }
                Err(err) => {
                    write_json(&json!({ "ok": false, "error": err.to_string(), "question_id": question.question_id }));
                    Ok(1)
                }
            }
        }
        "cancel" => {
            let Some(target) = parsed
                .positional
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            else {
                return Err("Usage: hc-bot run cancel <run_id|dispatch_id>".into());
            };
            let is_dispatch = store
                .get_dispatch(target)
                .map_err(|e| e.to_string())?
                .is_some();
            let req = if is_dispatch {
                RunCancelRequest::Dispatch {
                    dispatch_id: target.to_string(),
                }
            } else {
                RunCancelRequest::Run {
                    run_id: target.to_string(),
                }
            };
            if let Some(ep) = detect_live_endpoint(&state_dir).await {
                let (ok, body) =
                    post_daemon_json(ep.port, &ep.token, "/v1/orca/runs/cancel", &req).await?;
                write_json(&body);
                return Ok(if ok { 0 } else { 1 });
            }
            match controls.cancel(&req, None).await {
                Ok(resp) => {
                    write_json(&resp);
                    Ok(0)
                }
                Err(err) => {
                    write_json(&json!({ "ok": false, "error": err.to_string(), "target": target }));
                    Ok(1)
                }
            }
        }
        _ => Err("Usage: hc-bot run <status|answer|cancel>".into()),
    }
}
