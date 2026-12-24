use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use axum::body::to_bytes;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use futures_util::{SinkExt, StreamExt};
use herdr_bot_core::{CoreConfig, CoreError, CoreHandle};
use herdr_bot_protocol::{ChatEventRecord, EventsPage, WsServerFrame};
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::{Message, protocol::frame::coding::CloseCode};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

use crate::http::ApiError;
use crate::server::ServerState;

const TOKEN: &str = "test-daemon-token-1234567890";
const CHAT: &str = "daemon-test";
const DEADLINE: Duration = Duration::from_secs(8);
type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

struct TestDaemon {
    root: PathBuf,
    port: u16,
    client: Client,
    core: CoreHandle,
    stop: Option<oneshot::Sender<()>>,
    task: JoinHandle<std::io::Result<()>>,
}

impl TestDaemon {
    async fn start() -> Self {
        let root = std::env::temp_dir().join(format!(
            "herdr-botd-test-{}",
            crate::random_token().unwrap()
        ));
        let core = CoreHandle::open(CoreConfig {
            state_dir: root.join("state"),
            config_dir: root.join("config"),
            cwd: root.clone(),
            env: BTreeMap::from([
                ("HOME".into(), root.join("home").display().to_string()),
                (
                    "HERDR_APP_HOME".into(),
                    root.join("app").display().to_string(),
                ),
                ("HERDR_BOT_MODEL".into(), "deterministic".into()),
            ]),
        })
        .await
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (stop, stopping) = oneshot::channel();
        let state = ServerState::new(core.clone(), TOKEN, 7);
        let task = tokio::spawn(crate::server::serve(listener, state, async move {
            let _ = stopping.await;
        }));
        let client = Client::builder()
            .no_proxy()
            .timeout(DEADLINE)
            .build()
            .unwrap();
        Self {
            root,
            port,
            client,
            core,
            stop: Some(stop),
            task,
        }
    }

    fn get(&self, path: &str) -> RequestBuilder {
        self.client
            .get(format!("http://127.0.0.1:{}{path}", self.port))
    }

    fn post(&self, path: &str, body: Value) -> RequestBuilder {
        self.client
            .post(format!("http://127.0.0.1:{}{path}", self.port))
            .json(&body)
    }

    async fn socket(&self) -> Socket {
        let url = format!("ws://127.0.0.1:{}/v1/ws", self.port);
        timeout(DEADLINE, connect_async(url))
            .await
            .unwrap()
            .unwrap()
            .0
    }

    async fn shutdown(&mut self) {
        self.stop.take().unwrap().send(()).unwrap();
        timeout(DEADLINE, &mut self.task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        self.core.shutdown().await.unwrap();
    }
}

impl Drop for TestDaemon {
    fn drop(&mut self) {
        self.task.abort();
        let _ = fs::remove_dir_all(&self.root);
    }
}

async fn request(request: RequestBuilder, status: StatusCode) -> Value {
    let response = request.send().await.unwrap();
    let actual = response.status();
    let body: Value = response.json().await.unwrap();
    assert_eq!(actual, status, "{body}");
    body
}

async fn send(socket: &mut Socket, frame: Value) {
    socket
        .send(Message::Text(frame.to_string().into()))
        .await
        .unwrap();
}

async fn message(socket: &mut Socket) -> Message {
    timeout(DEADLINE, socket.next())
        .await
        .expect("WS response timed out")
        .unwrap()
        .unwrap()
}

async fn frame(socket: &mut Socket) -> WsServerFrame {
    match message(socket).await {
        Message::Text(text) => serde_json::from_str(text.as_str()).unwrap(),
        frame => panic!("Expected a JSON frame, got {frame:?}"),
    }
}

async fn authenticate(socket: &mut Socket, chat: &str, after_seq: u64) {
    send(
        socket,
        json!({ "type": "auth", "token": TOKEN, "chat_id": chat, "after_seq": after_seq }),
    )
    .await;
    assert!(matches!(frame(socket).await,
        WsServerFrame::AuthOk { chat_id: Some(id), after_seq: actual, active_model: Some(model) }
        if id == chat && actual == after_seq && model.provider == "deterministic"
    ));
}

#[tokio::test]
async fn http_authentication_and_phase_three_routes() {
    let mut daemon = TestDaemon::start().await;
    assert_eq!(
        request(daemon.get("/v1/health"), StatusCode::OK).await,
        json!({
            "ok": true, "pid": std::process::id(), "generation": 7, "channel": "herdr_local",
        })
    );
    for req in [
        daemon.get("/v1/chat/events"),
        daemon.get("/v1/chat/events").bearer_auth("wrong"),
        daemon
            .get("/v1/chat/turns?chat_id=default")
            .header("x-bot-token", TOKEN),
    ] {
        assert_eq!(
            request(req, StatusCode::UNAUTHORIZED).await,
            json!({ "ok": false, "error": "unauthorized" })
        );
    }
    for route in [
        "/v1/stats",
        "/v1/summary",
        "/v1/orca/board",
        "/v1/chat/events",
    ] {
        assert_eq!(
            request(
                daemon.get(route).header("x-bot-token", TOKEN),
                StatusCode::OK
            )
            .await["ok"],
            true
        );
    }
    assert_eq!(
        request(
            daemon.get("/v1/missing").bearer_auth(TOKEN),
            StatusCode::NOT_FOUND
        )
        .await,
        json!({ "ok": false, "error": "not_found" })
    );

    for (route, code) in [
        ("/v1/threads/open", "threads_unavailable"),
        ("/v1/threads/stop", "threads_unavailable"),
        ("/v1/threads/close", "threads_unavailable"),
        ("/v1/projects/sync", "threads_unavailable"),
        ("/v1/worker/dispatch", "worker_dispatch_unavailable"),
        ("/v1/worker/keep", "worker_keep_unavailable"),
        ("/v1/proposals/action", "proposals_unavailable"),
        ("/v1/orca/runs/answer", "runs_unavailable"),
        ("/v1/orca/runs/cancel", "runs_unavailable"),
    ] {
        assert_eq!(
            request(daemon.post(route, json!({})), StatusCode::UNAUTHORIZED).await["error"],
            "unauthorized"
        );
        assert_eq!(
            request(
                daemon.post(route, json!({})).bearer_auth(TOKEN),
                StatusCode::SERVICE_UNAVAILABLE
            )
            .await,
            json!({ "ok": false, "error": code })
        );
    }
    daemon.shutdown().await;
}

#[tokio::test]
async fn core_errors_map_to_json_statuses() {
    for (error, status, code) in [
        (
            CoreError::InvalidInput("test".into()),
            StatusCode::BAD_REQUEST,
            "invalid_payload",
        ),
        (
            CoreError::InvalidInput("adopt_failed: Proposal is no longer pending".into()),
            StatusCode::BAD_REQUEST,
            "adopt_failed",
        ),
        (
            CoreError::Conflict {
                code: "invalid_proposal_action",
                message: "Action 'start' is not allowed".into(),
            },
            StatusCode::CONFLICT,
            "invalid_proposal_action",
        ),
        (
            CoreError::Unauthorized,
            StatusCode::UNAUTHORIZED,
            "unauthorized",
        ),
        (
            CoreError::Forbidden("test".into()),
            StatusCode::FORBIDDEN,
            "forbidden",
        ),
        (
            CoreError::Forbidden(
                "approval_chat_mismatch: Approval request belongs to a different chat".into(),
            ),
            StatusCode::FORBIDDEN,
            "approval_chat_mismatch",
        ),
        (
            CoreError::NotFound("test".into()),
            StatusCode::NOT_FOUND,
            "not_found",
        ),
        (
            CoreError::Conflict {
                code: "test_conflict",
                message: "test".into(),
            },
            StatusCode::CONFLICT,
            "test_conflict",
        ),
        (
            CoreError::Unavailable {
                code: "test_unavailable",
                message: "test".into(),
            },
            StatusCode::SERVICE_UNAVAILABLE,
            "test_unavailable",
        ),
        (
            CoreError::Internal("private detail".into()),
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
        ),
    ] {
        let response = ApiError::from(error).into_response();
        assert_eq!(response.status(), status);
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
        assert_eq!(body["ok"], false);
        assert_eq!(body["error"], code);
        if status == StatusCode::INTERNAL_SERVER_ERROR {
            assert!(body.get("message").is_none());
        }
    }
}

#[tokio::test]
async fn http_phase_two_reads_and_writes() {
    let mut daemon = TestDaemon::start().await;
    assert_eq!(
        request(
            daemon
                .get("/v1/chat/events?after_seq=-1")
                .bearer_auth(TOKEN),
            StatusCode::BAD_REQUEST
        )
        .await["error"],
        "invalid_query"
    );
    assert_eq!(
        request(
            daemon
                .post("/v1/chat/send", json!({ "text": "missing message ID" }))
                .bearer_auth(TOKEN),
            StatusCode::BAD_REQUEST
        )
        .await["error"],
        "invalid_payload"
    );

    let ensure = json!({ "chat_id": CHAT, "bot_id": "main", "scope_repo": "daemon-repo" });
    for _ in 0..2 {
        assert_eq!(
            request(
                daemon
                    .post("/v1/chat/ensure", ensure.clone())
                    .bearer_auth(TOKEN),
                StatusCode::OK
            )
            .await,
            json!({ "ok": true, "chat_id": CHAT, "bot_id": "main", "last_seq": 0 })
        );
    }
    let initial_model = request(
        daemon
            .get("/v1/models?source_chat_id=daemon-test")
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(initial_model["active"]["provider"], "deterministic");
    let mut subscriber = daemon.socket().await;
    authenticate(&mut subscriber, CHAT, 0).await;
    for body in [
        json!({ "patch": { "provider": "deterministic" } }),
        json!({ "provider": "deterministic" }),
    ] {
        let selected = request(
            daemon.post("/v1/models/select", body).bearer_auth(TOKEN),
            StatusCode::OK,
        )
        .await;
        assert_eq!(selected["active"]["provider"], "deterministic");
    }

    let sent = json!({ "chat_id": CHAT, "client_msg_id": "message-1", "text": "Hello" });
    let accepted = request(
        daemon
            .post("/v1/chat/send", sent.clone())
            .header("x-bot-token", TOKEN),
        StatusCode::ACCEPTED,
    )
    .await;
    let duplicate = request(
        daemon.post("/v1/chat/send", sent).bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(duplicate["duplicate"], true);
    assert_eq!(duplicate["turn_id"], accepted["turn_id"]);
    assert_eq!(
        request(
            daemon
                .post(
                    "/v1/chat/send",
                    json!({ "chat_id": CHAT, "client_msg_id": "message-1", "text": "Different" })
                )
                .bearer_auth(TOKEN),
            StatusCode::CONFLICT
        )
        .await["error"],
        "idempotency_conflict"
    );
    let done = wait_for_events(&daemon, 1).await;
    let snapshot = request(
        daemon
            .get("/v1/chat/turns?chat_id=daemon-test")
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(snapshot["turns"][0]["reply_md"], "Understood: Hello");
    assert_eq!(snapshot["last_seq"], done.last().unwrap().seq);
    assert_eq!(
        request(
            daemon
                .post("/v1/chat/cancel", json!({ "chat_id": CHAT }))
                .bearer_auth(TOKEN),
            StatusCode::OK
        )
        .await["cancelled"],
        false
    );

    let correction = request(daemon.post("/v1/corrections", json!({ "chat_id": CHAT, "repo_slug": "daemon-repo", "quoted_text": "Keep things deterministic" })).header("x-bot-token", TOKEN), StatusCode::CREATED).await;
    assert_eq!(correction["correction"]["chat_id"], CHAT);
    let recalled = request(
        daemon
            .get("/v1/memory/recall?repo_slug=daemon-repo")
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert!(recalled["pitfalls"].is_array());
    assert!(recalled["user_corrections"].is_array());
    assert!(recalled["episodes"].is_array());
    assert_eq!(
        request(
            daemon
                .post(
                    "/v1/orca/items/action",
                    json!({ "item_id": "missing", "action": "close" })
                )
                .header("x-bot-token", TOKEN),
            StatusCode::NOT_FOUND
        )
        .await["error"],
        "item_not_found"
    );
    for path in ["/v1/orca/runs", "/v1/orca/runs/get"] {
        assert_eq!(
            request(daemon.get(path).bearer_auth(TOKEN), StatusCode::OK).await,
            json!({ "ok": true, "runs": [] })
        );
    }
    daemon.shutdown().await;
}

#[tokio::test]
async fn websocket_authentication_times_out_and_closes_with_4001() {
    let mut daemon = TestDaemon::start().await;
    let mut wrong = daemon.socket().await;
    send(&mut wrong, json!({ "type": "auth", "token": "wrong" })).await;
    assert_auth_rejected(&mut wrong, "invalid_auth_frame").await;

    let mut silent = daemon.socket().await;
    assert_auth_rejected(&mut silent, "auth_timeout").await;
    daemon.shutdown().await;
}

async fn assert_auth_rejected(socket: &mut Socket, reason: &str) {
    assert!(matches!(frame(socket).await,
        WsServerFrame::Error { code: Some(code), reason: Some(actual), .. }
        if code == "unauthorized" && actual == reason
    ));
    assert!(matches!(message(socket).await,
        Message::Close(Some(frame)) if u16::from(frame.code) == 4001
    ));
}

async fn wait_for_events(daemon: &TestDaemon, done_count: usize) -> Vec<ChatEventRecord> {
    timeout(DEADLINE, async {
        loop {
            let page = request(
                daemon
                    .get("/v1/chat/events?chat_id=daemon-test&limit=1000")
                    .bearer_auth(TOKEN),
                StatusCode::OK,
            )
            .await;
            let page: EventsPage = serde_json::from_value(page).unwrap();
            if page
                .events
                .iter()
                .filter(|event| event.kind == "turn_done")
                .count()
                >= done_count
            {
                return page.events;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turns did not finish")
}

#[tokio::test]
async fn websocket_replays_multiple_pages_then_follows_durable_events() {
    let mut daemon = TestDaemon::start().await;
    const TURNS: usize = 36;
    for n in 0..TURNS {
        request(daemon.post("/v1/chat/send", json!({
            "chat_id": CHAT, "client_msg_id": format!("seed-{n}"), "text": format!("seed {n}"),
        })).bearer_auth(TOKEN), StatusCode::ACCEPTED).await;
    }
    let history = wait_for_events(&daemon, TURNS).await;
    assert!(
        history.len() > 128,
        "the replay must exceed one queue of 128 frames"
    );
    let after_seq = history[2].seq;
    let mut socket = daemon.socket().await;
    authenticate(&mut socket, CHAT, after_seq).await;
    send(
        &mut socket,
        json!({ "type": "chat_send", "client_msg_id": "live-1", "text": "During replay" }),
    )
    .await;

    let mut seen = Vec::new();
    let mut acknowledged = None;
    let mut done = None;
    timeout(DEADLINE, async {
        while acknowledged.is_none() || acknowledged != done {
            let received = frame(&mut socket).await;
            if let WsServerFrame::Ack {
                client_msg_id: Some(id),
                turn_id,
                duplicate: Some(false),
            } = received
            {
                assert_eq!(id, "live-1");
                acknowledged = turn_id;
            } else {
                let event = received.into_event().expect("event or acknowledgement");
                if event.kind == "turn_done" {
                    done.clone_from(&event.turn_id);
                }
                seen.push(event);
            }
        }
    })
    .await
    .expect("history did not reach live completion");
    let expected = wait_for_events(&daemon, TURNS + 1).await;
    assert_eq!(seen, expected[3..]);

    let last_seq = seen.last().unwrap().seq;
    let request_body =
        json!({ "chat_id": CHAT, "client_msg_id": "live-2", "text": "After replay" });
    request(
        daemon
            .post("/v1/chat/send", request_body)
            .bearer_auth(TOKEN),
        StatusCode::ACCEPTED,
    )
    .await;
    let expected_live = wait_for_events(&daemon, TURNS + 2).await;
    for expected in expected_live
        .into_iter()
        .filter(|event| event.seq > last_seq)
    {
        assert_eq!(frame(&mut socket).await.into_event(), Some(expected));
    }
    daemon.shutdown().await;
}

#[tokio::test]
async fn websocket_controls_and_graceful_shutdown() {
    let mut daemon = TestDaemon::start().await;
    let mut socket = daemon.socket().await;
    authenticate(&mut socket, CHAT, 0).await;
    send(&mut socket, json!({ "type": "ping" })).await;
    assert!(matches!(
        frame(&mut socket).await,
        WsServerFrame::Pong { ts: Some(_) }
    ));
    send(
        &mut socket,
        json!({ "type": "subscribe", "chat_id": "other", "after_seq": 50 }),
    )
    .await;
    assert!(matches!(frame(&mut socket).await,
        WsServerFrame::Subscribed { chat_id: Some(id), after_seq: 50, .. } if id == "other"
    ));
    send(&mut socket, json!({ "type": "chat_cancel" })).await;
    assert!(matches!(frame(&mut socket).await,
        WsServerFrame::ChatCancelOk { chat_id: Some(id), turn_id: None, cancelled: false } if id == "other"
    ));
    send(
        &mut socket,
        json!({ "type": "correction", "quoted_text": "Use test data" }),
    )
    .await;
    assert!(matches!(frame(&mut socket).await,
        WsServerFrame::CorrectionOk { correction } if correction.chat_id == "other" && correction.quoted_text == "Use test data"
    ));
    for (input, code) in [
        (
            json!({ "type": "worker_keep", "terminal_id": "terminal-1" }),
            "worker_keep_unavailable",
        ),
        (
            json!({ "type": "proposal_action", "proposal_id": "proposal-1", "action": "adopt" }),
            "proposals_unavailable",
        ),
    ] {
        send(&mut socket, input).await;
        assert!(
            matches!(frame(&mut socket).await, WsServerFrame::Error { code: Some(actual), .. } if actual == code)
        );
    }

    let mut unauthenticated = daemon.socket().await;
    daemon.shutdown().await;
    for socket in [&mut socket, &mut unauthenticated] {
        assert!(matches!(message(socket).await,
            Message::Close(Some(frame)) if frame.code == CloseCode::Away && frame.reason == "server_stopping"
        ));
    }
    assert!(daemon.get("/v1/health").send().await.is_err());
}

#[tokio::test]
async fn chat_clear_and_threads_http_endpoints_and_daemon_client() {
    let mut daemon = TestDaemon::start().await;

    // Unauthenticated requests are rejected with 401.
    request(
        daemon.post("/v1/chat/clear", json!({})),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    request(daemon.get("/v1/chat/threads"), StatusCode::UNAUTHORIZED).await;

    // Invalid query params and payloads are rejected with compact 400 JSON bodies.
    assert_eq!(
        request(
            daemon
                .get("/v1/chat/threads?include_archived=maybe")
                .bearer_auth(TOKEN),
            StatusCode::BAD_REQUEST,
        )
        .await,
        json!({ "ok": false, "error": "invalid_query" })
    );
    assert_eq!(
        request(
            daemon
                .get("/v1/chat/threads?chat_id=bad%20id")
                .bearer_auth(TOKEN),
            StatusCode::BAD_REQUEST,
        )
        .await,
        json!({ "ok": false, "error": "invalid_query" })
    );
    for bad_body in [
        json!({ "chat_id": "" }),
        json!({ "chat_id": "   " }),
        json!({ "chat_id": "bad id" }),
        json!({ "chat_id": "bad\nid" }),
        json!({ "chat_id": "bad\u{0007}id" }),
        Value::Null,
    ] {
        assert_eq!(
            request(
                daemon.post("/v1/chat/clear", bad_body).bearer_auth(TOKEN),
                StatusCode::BAD_REQUEST,
            )
            .await,
            json!({ "ok": false, "error": "invalid_payload" })
        );
    }
    for bad_turns_url in [
        "/v1/chat/turns?chat_id=bad%20id",
        "/v1/chat/turns?chat_id=bad%0Aid",
        "/v1/chat/turns?chat_id=default&limit=",
        "/v1/chat/turns?chat_id=default&limit=0",
        "/v1/chat/turns?chat_id=default&limit=06",
        "/v1/chat/turns?chat_id=default&limit=%2B5",
        "/v1/chat/turns?chat_id=default&limit=-1",
        "/v1/chat/turns?chat_id=default&limit=1.5",
        "/v1/chat/turns?chat_id=default&limit=101",
        "/v1/chat/turns?chat_id=default&limit=abc",
    ] {
        assert_eq!(
            request(
                daemon.get(bad_turns_url).bearer_auth(TOKEN),
                StatusCode::BAD_REQUEST,
            )
            .await,
            json!({ "ok": false, "error": "invalid_query" }),
            "expected compact invalid_query for {bad_turns_url}"
        );
    }

    // Unpersisted chat_id resolves consistently to "main" across turns & clear.
    let ghost_turns = request(
        daemon
            .get("/v1/chat/turns?chat_id=ghost:thread&limit=6")
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(ghost_turns["bot_id"], "main");
    let ghost_cleared = request(
        daemon
            .post("/v1/chat/clear", json!({ "chat_id": "ghost:thread" }))
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(ghost_cleared["ok"], true);
    assert_eq!(ghost_cleared["chat_id"], "ghost:thread");
    assert_eq!(ghost_cleared["context_epoch"], 2);

    // Send a turn on Home Chat ("default") and on a named thread.
    request(
        daemon
            .post(
                "/v1/chat/send",
                json!({
                    "chat_id": "default",
                    "client_msg_id": "home-1",
                    "text": "你好 Home Chat",
                    "scope_repo": "herdr-bot"
                }),
            )
            .bearer_auth(TOKEN),
        StatusCode::ACCEPTED,
    )
    .await;
    request(
        daemon
            .post(
                "/v1/chat/send",
                json!({
                    "chat_id": "main:topic-a",
                    "client_msg_id": "topic-1",
                    "text": "讨论专题 A",
                    "scope_repo": "herdr-bot"
                }),
            )
            .bearer_auth(TOKEN),
        StatusCode::ACCEPTED,
    )
    .await;

    // Wait for both turns to complete via DaemonClient.
    let ep = herdr_bot_protocol::EndpointFile {
        port: daemon.port,
        token: TOKEN.to_string(),
        pid: std::process::id(),
        generation: 7,
    };
    let cli = herdr_bot_protocol::DaemonClient::new(ep).unwrap();
    timeout(DEADLINE, async {
        loop {
            let t_home = cli.chat_turns("default", 6).await.unwrap();
            let t_topic = cli.chat_turns("main:topic-a", 6).await.unwrap();
            if t_home
                .turns
                .first()
                .is_some_and(|t| t.status == "succeeded")
                && t_topic
                    .turns
                    .first()
                    .is_some_and(|t| t.status == "succeeded")
            {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("turns did not finish");

    // GET /v1/chat/threads lists Home Chat first with preview and context_epoch = 1.
    // Note: "ghost:thread" was also created under "main" by the clear test above.
    let threads = cli.chat_threads(Some("main"), false).await.unwrap();
    assert!(threads.ok);
    assert_eq!(threads.bot_id, "main");
    assert_eq!(threads.threads.len(), 3);
    assert_eq!(threads.threads[0].chat_id, "default");
    assert!(threads.threads[0].is_home);
    assert_eq!(threads.threads[0].context_epoch, 1);
    assert_eq!(
        threads.threads[0].last_turn_preview.as_deref(),
        Some("你好 Home Chat")
    );
    let topic = threads
        .threads
        .iter()
        .find(|t| t.chat_id == "main:topic-a")
        .expect("main:topic-a listed");
    assert!(!topic.is_home);

    // If legacy "main" thread also exists alongside "default", ONLY "default" is marked is_home.
    request(
        daemon
            .post(
                "/v1/chat/ensure",
                json!({ "chat_id": "main", "bot_id": "main" }),
            )
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    let dual_home = cli.chat_threads(Some("main"), false).await.unwrap();
    let homes: Vec<&str> = dual_home
        .threads
        .iter()
        .filter(|t| t.is_home)
        .map(|t| t.chat_id.as_str())
        .collect();
    assert_eq!(homes, vec!["default"]);

    // POST /v1/chat/clear with omitted chat_id defaults to "default".
    let cleared = cli.chat_clear(None).await.unwrap();
    assert!(cleared.ok);
    assert_eq!(cleared.chat_id, "default");
    assert_eq!(cleared.context_epoch, 2);
    assert_eq!(cleared.frozen_memory_epoch, 2);
    assert!(cleared.cleared_after_rowid >= 1);
    assert!(cleared.last_seq > 0);

    // GET /v1/chat/turns after clear returns empty turns for "default", untouched for "main:topic-a".
    let after_home = cli.chat_turns("default", 6).await.unwrap();
    assert!(after_home.turns.is_empty());
    let after_topic = cli.chat_turns("main:topic-a", 6).await.unwrap();
    assert_eq!(after_topic.turns.len(), 1);

    // Threads list reflects updated context_epoch=2 and cleared preview=None for Home Chat.
    let threads_after = cli.chat_threads(Some("main"), false).await.unwrap();
    assert_eq!(threads_after.threads[0].context_epoch, 2);
    assert!(threads_after.threads[0].last_turn_preview.is_none());

    // Empty body POST /v1/chat/clear also succeeds (advancing default to epoch 3).
    let empty_body_res = request(
        daemon
            .client
            .post(format!("http://127.0.0.1:{}/v1/chat/clear", daemon.port))
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(empty_body_res["context_epoch"], 3);

    // Persisted chat owned by a removed bot returns compact 404 { ok: false, error: "bot_not_found" }.
    let ephemeral_dir = daemon.root.join("config/bots/ephemeral");
    fs::create_dir_all(&ephemeral_dir).unwrap();
    fs::write(ephemeral_dir.join("bot.toml"), "name = \"ephemeral\"\n").unwrap();
    request(
        daemon
            .post(
                "/v1/chat/ensure",
                json!({ "chat_id": "ephemeral:home", "bot_id": "ephemeral" }),
            )
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    fs::remove_dir_all(&ephemeral_dir).unwrap();
    assert_eq!(
        request(
            daemon
                .post("/v1/chat/clear", json!({ "chat_id": "ephemeral:home" }))
                .bearer_auth(TOKEN),
            StatusCode::NOT_FOUND,
        )
        .await,
        json!({ "ok": false, "error": "bot_not_found" })
    );

    daemon.shutdown().await;
}

#[tokio::test]
async fn chat_clear_returns_409_while_turn_is_running_and_succeeds_after_cancel() {
    use std::os::unix::fs::PermissionsExt;

    let root = std::env::temp_dir().join(format!(
        "herdr-botd-clear409-{}",
        crate::random_token().unwrap()
    ));
    let bin_dir = root.join("bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let mock_script = bin_dir.join("slow-codex.py");
    let script = r#"#!/usr/bin/env python3
import json, os, sys, time

pid = os.getpid()
thread_id = f"thr_{pid}"
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method", "")
    req_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"serverInfo": {"name": "slow-codex"}}}) + "\n")
        sys.stdout.flush()
    elif method == "initialized":
        continue
    elif method == "thread/start":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"thread": {"id": thread_id}, "model": "slow-1"}}) + "\n")
        sys.stdout.flush()
    elif method == "turn/start":
        tid = "ct_1"
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"turn": {"id": tid}}}) + "\n")
        sys.stdout.flush()
        time.sleep(8)
    elif method == "turn/interrupt":
        tid = params.get("turnId", "ct_1")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": thread_id, "turnId": tid, "turn": {"id": tid, "status": "interrupted"}}}) + "\n")
        sys.stdout.flush()
"#;
    fs::write(&mock_script, script).unwrap();
    fs::set_permissions(&mock_script, fs::Permissions::from_mode(0o755)).unwrap();

    let config_dir = root.join("config");
    let main_bot_dir = config_dir.join("bots/main");
    fs::create_dir_all(&main_bot_dir).unwrap();
    fs::write(
        main_bot_dir.join("bot.toml"),
        format!(
            "[model]\nprovider = \"codex\"\nmodel = \"slow-1\"\n\n[agents.codex]\ncommand = \"{}\"\n",
            mock_script.display()
        ),
    )
    .unwrap();

    let core = CoreHandle::open(CoreConfig {
        state_dir: root.join("state"),
        config_dir,
        cwd: root.clone(),
        env: BTreeMap::from([
            ("HOME".into(), root.join("home").display().to_string()),
            ("PATH".into(), "/usr/bin:/bin".into()),
        ]),
    })
    .await
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop, stopping) = oneshot::channel();
    let state = ServerState::new(core.clone(), TOKEN, 9);
    let task = tokio::spawn(crate::server::serve(listener, state, async move {
        let _ = stopping.await;
    }));
    let http = Client::builder().no_proxy().timeout(DEADLINE).build().unwrap();

    // Start slow turn.
    request(
        http.post(format!("http://127.0.0.1:{port}/v1/chat/send"))
            .bearer_auth(TOKEN)
            .json(&json!({
                "chat_id": "default",
                "client_msg_id": "slow-1",
                "text": "SLOW_TURN"
            })),
        StatusCode::ACCEPTED,
    )
    .await;

    // Wait briefly for turn to enter running state, then call POST /v1/chat/clear -> 409!
    sleep(Duration::from_millis(120)).await;
    let conflict = request(
        http.post(format!("http://127.0.0.1:{port}/v1/chat/clear"))
            .bearer_auth(TOKEN)
            .json(&json!({ "chat_id": "default" })),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(
        conflict,
        json!({ "ok": false, "error": "turn_in_progress" })
    );

    // Cancel turn, wait for terminal turn_done, then /v1/chat/clear succeeds with 200.
    request(
        http.post(format!("http://127.0.0.1:{port}/v1/chat/cancel"))
            .bearer_auth(TOKEN)
            .json(&json!({ "chat_id": "default" })),
        StatusCode::OK,
    )
    .await;

    timeout(DEADLINE, async {
        loop {
            let resp = request(
                http.get(format!("http://127.0.0.1:{port}/v1/chat/turns?chat_id=default&limit=6"))
                    .bearer_auth(TOKEN),
                StatusCode::OK,
            )
            .await;
            if resp["turns"]
                .as_array()
                .and_then(|arr| arr.first())
                .and_then(|t| t["status"].as_str())
                .is_some_and(|st| matches!(st, "interrupted" | "failed" | "succeeded"))
            {
                break;
            }
            sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("cancelled turn did not reach terminal status");

    let cleared = request(
        http.post(format!("http://127.0.0.1:{port}/v1/chat/clear"))
            .bearer_auth(TOKEN)
            .json(&json!({ "chat_id": "default" })),
        StatusCode::OK,
    )
    .await;
    assert_eq!(cleared["ok"], true);
    assert_eq!(cleared["context_epoch"], 2);
    assert_eq!(cleared["frozen_memory_epoch"], 2);

    stop.send(()).unwrap();
    timeout(DEADLINE, task).await.unwrap().unwrap().unwrap();
    core.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn approvals_and_permissions_http_routes_enforce_auth_validation_and_persistence() {
    let mut daemon = TestDaemon::start().await;
    let rpc = herdr_bot_protocol::DaemonClient::new(herdr_bot_protocol::EndpointFile {
        port: daemon.port,
        token: TOKEN.into(),
        pid: std::process::id(),
        generation: 7,
    })
    .unwrap();

    // 1. Missing/invalid/bot token auth must be rejected with 401 on all 4 routes.
    for path in [
        "/v1/chat/approvals?chat_id=default",
        "/v1/permissions?bot_id=main",
    ] {
        let resp = daemon
            .client
            .get(format!("http://127.0.0.1:{}{path}", daemon.port))
            .header("x-bot-token", TOKEN)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "GET {path} must reject x-bot-token");
    }
    for (path, body) in [
        (
            "/v1/chat/approvals/decide",
            json!({"chat_id":"default","approval_id":"a1","decision":"allow_once"}),
        ),
        (
            "/v1/permissions",
            json!({"bot_id":"main","permission_mode":"ask"}),
        ),
    ] {
        let resp = daemon
            .client
            .post(format!("http://127.0.0.1:{}{path}", daemon.port))
            .header("x-bot-token", TOKEN)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "POST {path} must reject x-bot-token");
    }

    // 2. Empty approvals + 409 mode_downgrade while permission_mode is still none.
    let approvals = rpc.get_approvals("default").await.unwrap();
    assert!(approvals.ok);
    assert_eq!(approvals.chat_id, "default");
    assert!(approvals.approvals.is_empty());

    let downgraded_err = request(
        daemon
            .post(
                "/v1/chat/approvals/decide",
                json!({"chat_id":"default","approval_id":"missing","decision":"deny"}),
            )
            .bearer_auth(TOKEN),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(downgraded_err["error"], "mode_downgrade");

    // 3. Permissions GET defaults + non-main ask rejected with 400 + main ask persisted.
    let perms = rpc.get_permissions(Some("main")).await.unwrap();
    assert!(perms.ok);
    assert_eq!(perms.bot_id, "main");
    assert_eq!(perms.permission_mode, herdr_bot_protocol::PermissionMode::None);
    assert_eq!(perms.supported_providers, vec!["claude", "claude-carbon"]);

    let bad = request(
        daemon
            .post(
                "/v1/permissions",
                json!({"bot_id":"worker","permission_mode":"ask"}),
            )
            .bearer_auth(TOKEN),
        StatusCode::BAD_REQUEST,
    )
    .await;
    assert_eq!(bad["ok"], false);

    let updated = rpc
        .set_permission_mode(&herdr_bot_protocol::SetPermissionModeRequest {
            bot_id: Some("main".into()),
            permission_mode: herdr_bot_protocol::PermissionMode::Ask,
        })
        .await
        .unwrap();
    assert_eq!(updated.permission_mode, herdr_bot_protocol::PermissionMode::Ask);
    assert_eq!(
        rpc.get_permissions(Some("main")).await.unwrap().permission_mode,
        herdr_bot_protocol::PermissionMode::Ask
    );

    // 4. With permission_mode = ask, unknown approval decision returns 404.
    let not_found = request(
        daemon
            .post(
                "/v1/chat/approvals/decide",
                json!({"chat_id":"default","approval_id":"missing","decision":"deny"}),
            )
            .bearer_auth(TOKEN),
        StatusCode::NOT_FOUND,
    )
    .await;
    assert_eq!(not_found["ok"], false);

    let downgraded = rpc
        .set_permission_mode(&herdr_bot_protocol::SetPermissionModeRequest {
            bot_id: Some("main".into()),
            permission_mode: herdr_bot_protocol::PermissionMode::None,
        })
        .await
        .unwrap();
    assert_eq!(downgraded.permission_mode, herdr_bot_protocol::PermissionMode::None);

    daemon.shutdown().await;
}
