use std::env;
use std::time::Duration;

use herdr_bot_core::{CoreConfig, CoreHandle};
use herdr_bot_protocol::{
    ChatMessage, DaemonClient, ModelSelectionPatch, SendChatInput, SendChatRequest,
    default_config_dir, default_state_dir, detect_live_endpoint,
};
use serde_json::Value;
use uuid::Uuid;

use crate::flags::{env_map, parse_flags};

fn emit_chat_result(payload: &Value) -> i32 {
    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("failed");
    if status == "succeeded" {
        let reply = payload
            .get("reply_md")
            .and_then(Value::as_str)
            .unwrap_or("");
        println!("{reply}");
        return 0;
    }
    let detail = payload
        .get("error")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("Chat turn {status}"));
    eprintln!("{detail}");
    1
}

pub async fn run_chat_command(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flags(args);
    let message = parsed.positional.join(" ").trim().to_string();
    if message.is_empty() {
        return Err("Usage: hc-bot chat \"<message>\" [--chat <id>] [--repo <slug>]".into());
    }
    let chat_id = parsed.first("chat").unwrap_or("cli").to_string();
    let repo_slug = parsed.first("repo").map(str::to_string);
    let state_dir = default_state_dir();
    let config_dir = default_config_dir();

    if let Some(ep) = detect_live_endpoint(&state_dir).await {
        let client = DaemonClient::new(ep).map_err(|e| e.to_string())?;
        let mut cursor = client
            .latest_seq_fallback(&chat_id)
            .await
            .map_err(|e| format!("Could not read botd chat events: {e}"))?;
        let sent = client
            .send_chat(&SendChatRequest {
                chat_id: chat_id.clone(),
                client_msg_id: format!("cli-{}", Uuid::new_v4()),
                text: message,
                channel: "cli".into(),
                scope_repo: repo_slug,
                provider: parsed.first("provider").map(str::to_string),
                model: parsed.first("model").map(str::to_string),
                effort: parsed.first("effort").map(str::to_string),
            })
            .await
            .map_err(|e| format!("Chat send failed: {e}"))?;
        let turn_id = sent
            .turn_id
            .ok_or_else(|| "Chat send returned no turn_id".to_string())?;

        loop {
            let page = client
                .list_events(&chat_id, cursor, 200)
                .await
                .map_err(|e| format!("Could not read botd chat events: {e}"))?;
            if let Some(last) = page.last_seq {
                cursor = cursor.max(last);
            }
            for ev in page.events {
                cursor = cursor.max(ev.seq);
                if ev.turn_id.as_deref() == Some(turn_id.as_str()) && ev.kind == "turn_done" {
                    return Ok(emit_chat_result(&ev.payload));
                }
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    let core = CoreHandle::open(CoreConfig {
        state_dir,
        config_dir,
        cwd: env::current_dir().unwrap_or_else(|_| "/".into()),
        env: env_map(),
    })
    .await
    .map_err(|e| e.to_string())?;

    let mut wakeups = core.subscribe_wakeups();
    let before = core
        .list_events(Some(&chat_id), 0, 500)
        .await
        .map_err(|e| e.to_string())?;
    let mut cursor = before.last_seq.unwrap_or(0);

    let sent = core
        .enqueue_turn(SendChatInput {
            chat_id: chat_id.clone(),
            channel: "cli".into(),
            external_thread_id: None,
            message: ChatMessage {
                client_msg_id: format!("cli-{}", Uuid::new_v4()),
                text: message,
                scope_space_id: None,
                scope_repo: repo_slug,
                context_refs: Vec::new(),
                model_selection: ModelSelectionPatch {
                    provider: parsed.first("provider").map(str::to_string),
                    model: parsed.first("model").map(str::to_string),
                    effort: parsed.first("effort").map(str::to_string),
                },
            },
        })
        .await
        .map_err(|e| e.to_string())?;
    let turn_id = sent
        .turn_id
        .ok_or_else(|| "Chat turn returned no turn_id".to_string())?;

    loop {
        let page = core
            .list_events(Some(&chat_id), cursor, 200)
            .await
            .map_err(|e| e.to_string())?;
        if let Some(last) = page.last_seq {
            cursor = cursor.max(last);
        }
        for ev in page.events {
            cursor = cursor.max(ev.seq);
            if ev.turn_id.as_deref() == Some(turn_id.as_str()) && ev.kind == "turn_done" {
                return Ok(emit_chat_result(&ev.payload));
            }
        }
        let _ = tokio::time::timeout(Duration::from_millis(100), wakeups.recv()).await;
    }
}
