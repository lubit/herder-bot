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
    state: ServerState,
    hc: std::sync::Arc<FakeHcClient>,
    stop: Option<oneshot::Sender<()>>,
    task: JoinHandle<std::io::Result<()>>,
}

#[derive(Default)]
struct FakeHcClient {
    inner: std::sync::Mutex<FakeHcState>,
}

#[derive(Default)]
struct FakeHcState {
    next_id: u64,
    terminals: BTreeMap<String, herdr_bot_worker::hc_client::HcTerminal>,
    launched_args: Vec<Vec<String>>,
    killed: Vec<String>,
    sent: Vec<(String, String)>,
}

impl FakeHcClient {
    fn launched_args(&self) -> Vec<Vec<String>> {
        self.inner.lock().unwrap().launched_args.clone()
    }

    fn killed(&self) -> Vec<String> {
        self.inner.lock().unwrap().killed.clone()
    }

    fn sent(&self) -> Vec<(String, String)> {
        self.inner.lock().unwrap().sent.clone()
    }
}

impl herdr_bot_worker::HcClient for FakeHcClient {
    fn ls(
        &self,
    ) -> herdr_bot_worker::hc_client::HcFuture<'_, Vec<herdr_bot_worker::hc_client::HcTerminal>>
    {
        let items = self
            .inner
            .lock()
            .unwrap()
            .terminals
            .values()
            .cloned()
            .collect();
        Box::pin(async move { Ok(items) })
    }

    fn get(
        &self,
        terminal: &str,
    ) -> herdr_bot_worker::hc_client::HcFuture<'_, herdr_bot_worker::hc_client::HcTerminal> {
        let found = {
            let guard = self.inner.lock().unwrap();
            guard.terminals.get(terminal).cloned().or_else(|| {
                guard
                    .terminals
                    .values()
                    .find(|t| t.name.as_deref() == Some(terminal))
                    .cloned()
            })
        };
        Box::pin(async move {
            found.ok_or_else(|| herdr_bot_worker::HcError::Command {
                command: "get",
                kind: "not_found".into(),
            })
        })
    }

    fn core_session(
        &self,
    ) -> herdr_bot_worker::hc_client::HcFuture<'_, herdr_bot_worker::hc_client::HcCoreSession> {
        Box::pin(async {
            Ok(herdr_bot_worker::hc_client::HcCoreSession {
                host_id: "host-test".into(),
                core_session_id: "session-test".into(),
            })
        })
    }

    fn run_terminal(
        &self,
        args: &[String],
    ) -> herdr_bot_worker::hc_client::HcFuture<'_, herdr_bot_worker::hc_client::HcTerminal> {
        let mut guard = self.inner.lock().unwrap();
        guard.launched_args.push(args.to_vec());
        guard.next_id += 1;
        let address = format!("t{}", guard.next_id);
        let mut name = None;
        let mut cwd = None;
        let mut labels = BTreeMap::new();
        let mut iter = args.iter();
        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "--" => break,
                "--name" => name = iter.next().cloned(),
                "--cwd" => cwd = iter.next().cloned(),
                "--label" => {
                    if let Some(pair) = iter.next()
                        && let Some((k, v)) = pair.split_once('=')
                    {
                        labels.insert(k.to_string(), v.to_string());
                    }
                }
                _ => {}
            }
        }
        let terminal = herdr_bot_worker::hc_client::HcTerminal {
            address: address.clone(),
            name,
            cwd,
            labels: Some(labels),
            instance_id: Some(format!("inst-{}", guard.next_id)),
            state: Some("live".into()),
            created_ms: Some(1_700_000_000_000 + guard.next_id),
            ..Default::default()
        };
        guard.terminals.insert(address, terminal.clone());
        Box::pin(async move { Ok(terminal) })
    }

    fn connect_terminal_run(
        &self,
        _request: &herdr_bot_worker::hc_client::TerminalRunRequest,
    ) -> herdr_bot_worker::hc_client::HcFuture<'_, herdr_bot_worker::hc_client::HcTerminal> {
        Box::pin(async {
            Err(herdr_bot_worker::HcError::Command {
                command: "connect",
                kind: "not_implemented".into(),
            })
        })
    }

    fn send(
        &self,
        terminal: &str,
        message: &str,
    ) -> herdr_bot_worker::hc_client::HcFuture<'_, ()> {
        self.inner
            .lock()
            .unwrap()
            .sent
            .push((terminal.to_string(), message.to_string()));
        Box::pin(async { Ok(()) })
    }

    fn kill(&self, terminal: &str) -> herdr_bot_worker::hc_client::HcFuture<'_, ()> {
        let mut guard = self.inner.lock().unwrap();
        guard.killed.push(terminal.to_string());
        let key = if guard.terminals.contains_key(terminal) {
            Some(terminal.to_string())
        } else {
            guard
                .terminals
                .iter()
                .find(|(_, t)| t.name.as_deref() == Some(terminal))
                .map(|(k, _)| k.clone())
        };
        if let Some(k) = key
            && let Some(term) = guard.terminals.get_mut(&k)
        {
            term.state = Some("finished".into());
        }
        Box::pin(async { Ok(()) })
    }

    fn rm(&self, _terminal: &str) -> herdr_bot_worker::hc_client::HcFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

impl TestDaemon {
    async fn start() -> Self {
        let root = PathBuf::from("/tmp").join(format!(
            "hb-test-{}",
            &crate::random_token().unwrap()[..12]
        ));
        let config = CoreConfig {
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
        };
        let core = CoreHandle::open(config.clone()).await.unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (stop, stopping) = oneshot::channel();
        let hc = std::sync::Arc::new(FakeHcClient::default());
        let state = ServerState::with_hc(core.clone(), &config, hc.clone(), TOKEN, 7);
        let serve_state = state.clone();
        let task = tokio::spawn(crate::server::serve(listener, serve_state, async move {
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
            state,
            hc,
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

    for route in [
        "/v1/threads/open",
        "/v1/threads/stop",
        "/v1/threads/close",
        "/v1/projects/sync",
        "/v1/worker/dispatch",
        "/v1/worker/keep",
        "/v1/proposals/action",
        "/v1/orca/runs/answer",
        "/v1/orca/runs/cancel",
    ] {
        assert_eq!(
            request(daemon.post(route, json!({})), StatusCode::UNAUTHORIZED).await["error"],
            "unauthorized"
        );
    }
    for (route, expected_status) in [
        ("/v1/threads/open", StatusCode::BAD_REQUEST),
        ("/v1/threads/stop", StatusCode::BAD_REQUEST),
        ("/v1/threads/close", StatusCode::BAD_REQUEST),
        ("/v1/worker/dispatch", StatusCode::BAD_REQUEST),
        ("/v1/worker/keep", StatusCode::BAD_REQUEST),
        ("/v1/proposals/action", StatusCode::BAD_REQUEST),
        ("/v1/orca/runs/answer", StatusCode::BAD_REQUEST),
        ("/v1/orca/runs/cancel", StatusCode::BAD_REQUEST),
    ] {
        assert_eq!(
            request(
                daemon.post(route, json!({})).bearer_auth(TOKEN),
                expected_status
            )
            .await["error"],
            "invalid_payload"
        );
    }
    assert_eq!(
        request(
            daemon.post("/v1/projects/sync", json!({})).bearer_auth(TOKEN),
            StatusCode::OK
        )
        .await["ok"],
        true
    );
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
    send(
        &mut socket,
        json!({ "type": "worker_keep", "terminal_id": "terminal-1" }),
    )
    .await;
    let keep_err = frame(&mut socket).await;
    assert!(
        matches!(keep_err, WsServerFrame::Error { code: Some(ref actual), reason: Some(ref reason), .. } if actual == "keep_failed" && reason == "not_found"),
        "unexpected worker_keep frame: {keep_err:?}"
    );
    send(
        &mut socket,
        json!({ "type": "proposal_action", "proposal_id": "proposal-1", "action": "adopt" }),
    )
    .await;
    let prop_raw: Value = match message(&mut socket).await {
        Message::Text(text) => serde_json::from_str(text.as_str()).unwrap(),
        other => panic!("expected proposal_action_ok text frame, got {other:?}"),
    };
    assert_eq!(
        prop_raw,
        json!({
            "type": "proposal_action_ok",
            "proposal_id": "proposal-1",
            "action": "adopt",
            "accepted": true
        })
    );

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

    let config = CoreConfig {
        state_dir: root.join("state"),
        config_dir,
        cwd: root.clone(),
        env: BTreeMap::from([
            ("HOME".into(), root.join("home").display().to_string()),
            ("PATH".into(), "/usr/bin:/bin".into()),
        ]),
    };
    let core = CoreHandle::open(config.clone()).await.unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop, stopping) = oneshot::channel();
    let state = ServerState::with_hc(
        core.clone(),
        &config,
        std::sync::Arc::new(FakeHcClient::default()),
        TOKEN,
        9,
    );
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

#[tokio::test]
async fn worker_error_maps_to_expected_http_statuses() {
    use herdr_bot_worker::WorkerError;

    for (err, expected_status, expected_code) in [
        (
            WorkerError::InvalidInput("bad"),
            StatusCode::BAD_REQUEST,
            "invalid_payload",
        ),
        (
            WorkerError::Core(CoreError::Forbidden("denied".into())),
            StatusCode::FORBIDDEN,
            "forbidden",
        ),
        (
            WorkerError::NotFound("run_not_found"),
            StatusCode::NOT_FOUND,
            "run_not_found",
        ),
        (
            WorkerError::Conflict("already_settled"),
            StatusCode::CONFLICT,
            "already_settled",
        ),
        (
            WorkerError::VersionConflict {
                status: "answered".into(),
                version: 2,
            },
            StatusCode::CONFLICT,
            "version_conflict",
        ),
        (
            WorkerError::InvalidAnswer,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_answer",
        ),
        (
            WorkerError::Unavailable("busy"),
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
        ),
    ] {
        let resp = crate::worker_http::map_worker_error(err, "fallback").into_response();
        assert_eq!(resp.status(), expected_status);
        let bytes = to_bytes(resp.into_body(), 4096).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"], expected_code);
        if expected_code == "version_conflict" {
            assert_eq!(body["current"], json!({ "status": "answered", "version": 2 }));
        }
    }
}

#[tokio::test]
async fn stage1b_threads_projects_stopping_guard_and_legacy_routes() {
    let mut daemon = TestDaemon::start().await;

    // 1. Open a thread: launches hc-bot-tui (zero Bun), writes .mcp.json/CLAUDE.md/AGENTS.md.
    let opened = request(
        daemon
            .post(
                "/v1/threads/open",
                json!({
                    "chat_id": "thread-1",
                    "bot_id": "main",
                    "title": "Demo   Thread",
                    "scope_repo": "herdr-bot"
                }),
            )
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(opened["ok"], true);
    assert_eq!(opened["reused"], false);
    assert_eq!(opened["terminal_id"], "t1");
    let launched = daemon.hc.launched_args();
    assert_eq!(launched.len(), 1);
    assert!(launched[0].iter().any(|a| a.contains("hc-bot-tui")));
    assert!(launched[0].iter().any(|a| a == "--chat=thread-1"));
    assert!(!launched[0].iter().any(|a| a == "bun"));

    let main_bot_dir = daemon.root.join("config").join("bots").join("main");
    assert!(main_bot_dir.join("CLAUDE.md").is_file());
    assert!(main_bot_dir.join("AGENTS.md").is_file());
    let mcp_json: Value =
        serde_json::from_str(&fs::read_to_string(main_bot_dir.join(".mcp.json")).unwrap()).unwrap();
    assert_eq!(mcp_json["mcpServers"]["herdr-bot"]["args"], json!(["mcp"]));

    // Reopening reuses live terminal.
    let reopened = request(
        daemon
            .post("/v1/threads/open", json!({ "chat_id": "thread-1", "bot_id": "main" }))
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(reopened["reused"], true);
    assert_eq!(reopened["terminal_id"], "t1");

    // Bot mismatch returns 409.
    let mismatch = request(
        daemon
            .post("/v1/threads/open", json!({ "chat_id": "thread-1", "bot_id": "other" }))
            .bearer_auth(TOKEN),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(mismatch["error"], "bot_mismatch");

    // Cannot archive home chat -> 400.
    let bad_home = request(
        daemon
            .post("/v1/threads/close", json!({ "chat_id": "default", "archive": "always" }))
            .bearer_auth(TOKEN),
        StatusCode::BAD_REQUEST,
    )
    .await;
    assert_eq!(bad_home["error"], "cannot_archive_home_chat");

    // Sync projects writes main and sibling bot directories with markdown escaping.
    let sibling_dir = daemon.root.join("config").join("bots").join("review");
    fs::create_dir_all(&sibling_dir).unwrap();
    let synced = request(
        daemon
            .post(
                "/v1/projects/sync",
                json!({
                    "projects": [{
                        "name": "herdr_bot",
                        "path": "/repos/herdr-bot",
                        "branch": "main",
                        "space_id": "sp1"
                    }]
                }),
            )
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(synced["count"], 1);
    let main_projects = fs::read_to_string(main_bot_dir.join("projects.md")).unwrap();
    assert!(main_projects.contains("herdr\\_bot"));
    assert!(sibling_dir.join("projects.md").is_file());

    // Stop gate returns 409 thread_stopping on HTTP and WS chat_send.
    {
        let _guard = daemon.state.threads().mark_stopping_for_test("thread-1");
        let http_blocked = request(
            daemon
                .post(
                    "/v1/chat/send",
                    json!({ "chat_id": "thread-1", "client_msg_id": "stop-1", "text": "hi" }),
                )
                .bearer_auth(TOKEN),
            StatusCode::CONFLICT,
        )
        .await;
        assert_eq!(http_blocked["error"], "thread_stopping");

        let mut ws = daemon.socket().await;
        send(
            &mut ws,
            json!({ "type": "auth", "token": TOKEN, "chat_id": "thread-1" }),
        )
        .await;
        assert!(matches!(frame(&mut ws).await, WsServerFrame::AuthOk { .. }));
        send(
            &mut ws,
            json!({ "type": "chat_send", "chat_id": "thread-1", "client_msg_id": "stop-2", "text": "hi" }),
        )
        .await;
        assert!(matches!(
            frame(&mut ws).await,
            WsServerFrame::Error { code: Some(code), .. } if code == "thread_stopping"
        ));
    }

    // Stop and close empty thread with archive = "if_empty".
    let stopped = request(
        daemon
            .post("/v1/threads/stop", json!({ "chat_id": "thread-1" }))
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(stopped["stopped"], true);
    assert!(daemon.hc.killed().iter().any(|k| k.starts_with("bot-")));

    let closed = request(
        daemon
            .post("/v1/threads/close", json!({ "chat_id": "thread-1", "archive": "if_empty" }))
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(closed["archived"], true);

    // Legacy x-bot-token works for /v1/worker/keep and /v1/proposals/action.
    let legacy_keep_miss = request(
        daemon
            .post("/v1/worker/keep", json!({ "terminal_id": "missing-term" }))
            .header("x-bot-token", TOKEN),
        StatusCode::NOT_FOUND,
    )
    .await;
    assert_eq!(legacy_keep_miss["error"], "keep_failed");
    assert_eq!(legacy_keep_miss["updated"], 0);

    let legacy_prop = request(
        daemon
            .post(
                "/v1/proposals/action",
                json!({ "proposal_id": "non-db-prop", "action": "ignore" }),
            )
            .header("x-bot-token", TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(legacy_prop["result"]["accepted"], false);

    // Skill proposal in bot_items maps edit->defer and triggers notify on live thread terminal.
    let live_thread = request(
        daemon
            .post("/v1/threads/open", json!({ "chat_id": "thread-prop", "bot_id": "main" }))
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(live_thread["ok"], true);
    let now = herdr_bot_core::now_ms() as i64;
    daemon
        .core
        .db()
        .with_conn(|conn| {
            conn.execute(
                "INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, version, created_at, updated_at)
                 VALUES ('prop_db_1', 'thread-prop', 'skill_proposal', 'needs_you', 'Check lint', '{}', 1, ?1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
    let prop_edit = request(
        daemon
            .post(
                "/v1/proposals/action",
                json!({ "proposal_id": "prop_db_1", "action": "edit", "edited_content": "tweak" }),
            )
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(prop_edit["result"]["accepted"], true);
    let status: String = daemon
        .core
        .db()
        .with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT status FROM bot_items WHERE item_id = 'prop_db_1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap())
        })
        .unwrap();
    assert_eq!(status, "waiting");
    sleep(Duration::from_millis(80)).await;
    assert!(
        daemon
            .hc
            .sent()
            .iter()
            .any(|(_, msg)| msg.contains("Check lint") && msg.contains("defer"))
    );

    daemon.shutdown().await;
}

#[tokio::test]
async fn stage1b_worker_keep_run_answer_and_cancel_routes() {
    let mut daemon = TestDaemon::start().await;
    let now = herdr_bot_core::now_ms() as i64;
    daemon
        .core
        .db()
        .with_conn(|conn| {
            conn.execute(
                "INSERT INTO chats(chat_id, bot_id, channel, created_at, updated_at)
                 VALUES ('default', 'main', 'herdr_local', ?1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chat_turns(turn_id, chat_id, client_msg_id, user_text, turn_kind, status)
                 VALUES ('turn_orig', 'default', 'c1', 'go', 'user', 'running')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_work(work_id, source, external_id, generation, run_id, attempt_id, host_id, terminal_id, created_at)
                 VALUES ('work_kept', 'run', 'disp_kept', 1, 'r1', 'att_kept', 'host-test', 't_keep', ?1)",
                rusqlite::params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_runs(run_id, initiator_bot_id, origin_chat_id, origin_turn_id, origin_channel, objective, delegation_depth, status, created_at, updated_at)
                 VALUES ('run_1', 'main', 'default', 'turn_orig', 'herdr_local', 'ship', 0, 'running', ?1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_run_dispatches(dispatch_id, run_id, seq, target_kind, target_agent, title, task_spec, status, current_attempt_id, work_id, created_at, updated_at)
                 VALUES ('disp_kept', 'run_1', 1, 'worker', 'codex', 'Task K', 'spec', 'waiting_for_input', 'att_kept', 'work_kept', ?1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bot_run_questions(question_id, dispatch_id, attempt_id, event_id, kind, prompt, choices_json, allow_text, status, version, created_at)
                 VALUES ('q_1', 'disp_kept', 'att_kept', 'ev_1', 'question', 'Ship?', '[\"yes\",\"no\"]', 0, 'open', 1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

    // Missing question -> 404 question_not_found.
    let miss_q = request(
        daemon
            .post(
                "/v1/orca/runs/answer",
                json!({ "question_id": "missing", "expected_version": 1, "choice": "yes" }),
            )
            .bearer_auth(TOKEN),
        StatusCode::NOT_FOUND,
    )
    .await;
    assert_eq!(miss_q["error"], "question_not_found");

    // Disallowed text answer -> 422 invalid_answer.
    let bad_ans = request(
        daemon
            .post(
                "/v1/orca/runs/answer",
                json!({ "question_id": "q_1", "expected_version": 1, "text": "freeform" }),
            )
            .bearer_auth(TOKEN),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    assert_eq!(bad_ans["error"], "invalid_answer");

    // Valid answer using expected_version alias -> 200 delivery = pending.
    let answered = request(
        daemon
            .post(
                "/v1/orca/runs/answer",
                json!({ "question_id": "q_1", "expected_version": 1, "choice": "yes" }),
            )
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(answered["ok"], true);
    assert_eq!(answered["delivery"], "pending");
    assert_eq!(answered["question"]["status"], "answered");
    assert_eq!(answered["question"]["version"], 2);

    // Stale version -> 409 version_conflict with current snapshot.
    let conflict = request(
        daemon
            .post(
                "/v1/orca/runs/answer",
                json!({ "question_id": "q_1", "version": 1, "choice": "no" }),
            )
            .bearer_auth(TOKEN),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(conflict["error"], "version_conflict");
    assert_eq!(conflict["current"]["version"], 2);

    // WS worker_keep transitions kept work and marks dispatch taken_over.
    let mut ws = daemon.socket().await;
    send(
        &mut ws,
        json!({ "type": "auth", "token": TOKEN, "chat_id": "default" }),
    )
    .await;
    assert!(matches!(frame(&mut ws).await, WsServerFrame::AuthOk { .. }));
    send(
        &mut ws,
        json!({ "type": "worker_keep", "terminal_id": "t_keep", "work_id": "work_kept" }),
    )
    .await;
    let kept_frame: Value = match message(&mut ws).await {
        Message::Text(text) => serde_json::from_str(text.as_str()).unwrap(),
        other => panic!("expected worker_keep_ok text frame, got {other:?}"),
    };
    assert_eq!(kept_frame["type"], "worker_keep_ok");
    assert_eq!(kept_frame["human_kept"], 1);
    assert_eq!(kept_frame["dispatch_status"], "taken_over");

    // Cancel union rejects both run_id and dispatch_id.
    request(
        daemon
            .post(
                "/v1/orca/runs/cancel",
                json!({ "run_id": "run_1", "dispatch_id": "disp_kept" }),
            )
            .bearer_auth(TOKEN),
        StatusCode::BAD_REQUEST,
    )
    .await;

    // Canceling run respects taken_over and does not kill kept terminal.
    let canceled = request(
        daemon
            .post("/v1/orca/runs/cancel", json!({ "run_id": "run_1" }))
            .bearer_auth(TOKEN),
        StatusCode::OK,
    )
    .await;
    assert_eq!(canceled["ok"], true);
    assert_eq!(canceled["status"], "taken_over");
    assert_eq!(canceled["taken_over_dispatches"], json!(["disp_kept"]));
    assert!(daemon.hc.killed().is_empty());

    daemon.shutdown().await;
}

#[tokio::test]
async fn botd_sock_hook_listener_ingests_transcript_and_cleans_stale_socket() {
    use tokio::io::AsyncWriteExt;
    use tokio::net::UnixStream;

    let id = &uuid::Uuid::new_v4().simple().to_string()[..10];
    let root = std::path::PathBuf::from(format!("/tmp/hb-sock-{id}"));
    let state_dir = root.join("st");
    let config_dir = root.join("cfg");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&config_dir).unwrap();

    // Seed a stale socket file that refuses connections.
    let sock_path = state_dir.join("botd.sock");
    {
        let _stale = std::os::unix::net::UnixListener::bind(&sock_path).unwrap();
    }
    assert!(sock_path.exists());

    let core_cfg = CoreConfig {
        state_dir: state_dir.clone(),
        config_dir: config_dir.clone(),
        cwd: root.clone(),
        env: BTreeMap::new(),
    };
    let core = CoreHandle::open(core_cfg.clone()).await.unwrap();
    let db = core.db();
    let guard = crate::hook_listener::HookListenerGuard::bind(&state_dir)
        .await
        .unwrap();
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    let task = tokio::spawn(guard.run(db.clone(), core_cfg, stop_rx));

    // Write a transcript JSONL file and deliver a Stop hook over botd.sock.
    let transcript = root.join("tx.jsonl");
    let lines = [
        json!({
            "type": "user",
            "role": "user",
            "cwd": root.display().to_string(),
            "message": { "role": "user", "content": "fix hook listener" },
            "timestamp": 1_700_000_000_000u64
        })
        .to_string(),
        json!({
            "type": "user",
            "role": "user",
            "message": { "role": "user", "content": "don't skip stale probe" },
            "timestamp": 1_700_000_001_000u64
        })
        .to_string(),
    ]
    .join("\n");
    fs::write(&transcript, format!("{lines}\n")).unwrap();

    let hook_frame = format!(
        "{}\n",
        json!({
            "harness": "claude",
            "payload": {
                "hook_event_name": "Stop",
                "transcript_path": transcript.display().to_string(),
                "test_exit_code": 0
            }
        })
    );
    let mut client = UnixStream::connect(&sock_path).await.unwrap();
    client.write_all(hook_frame.as_bytes()).await.unwrap();
    client.shutdown().await.unwrap();
    drop(client);

    // Oversized frame (>256 KiB) must be dropped without crashing the listener.
    let mut big_client = UnixStream::connect(&sock_path).await.unwrap();
    let oversized = vec![b'a'; 260 * 1024];
    let _ = big_client.write_all(&oversized).await;
    drop(big_client);

    // Wait briefly for spawn_blocking hook ingestion.
    let mut ingested = 0i64;
    for _ in 0..40 {
        ingested = db
            .with_conn(|conn| {
                Ok(conn
                    .query_row("SELECT COUNT(*) FROM episodes", [], |r| r.get(0))
                    .unwrap())
            })
            .unwrap();
        if ingested > 0 {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(ingested, 1);

    stop_tx.send_replace(true);
    task.await.unwrap();
    assert!(!sock_path.exists());

    let _ = fs::remove_dir_all(&root);
}
