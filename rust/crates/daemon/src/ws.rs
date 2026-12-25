use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade, close_code};
use axum::http::StatusCode;
use axum::response::Response;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use herdr_bot_protocol::{ChatEventRecord, SendChatInput, WsClientFrame, WsServerFrame};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::timeout;

use crate::http::{
    ApiError, CHANNEL, DEFAULT_CHAT, MAX_REQUEST_BYTES, valid_chat, valid_cursor, validate_cancel,
    validate_correction, validate_send,
};
use crate::server::{ServerState, Subscription, wait_for_stop};
use crate::worker_http;

const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(2);
const CLOSE_TIMEOUT: Duration = Duration::from_millis(500);
const QUEUE_CAPACITY: usize = 128;
const PAGE_SIZE: usize = 32;

pub(crate) async fn upgrade(
    State(state): State<ServerState>,
    upgrade: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> Result<Response, ApiError> {
    let upgrade =
        upgrade.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "websocket_upgrade_failed"))?;
    let stopping = state.stopping();
    Ok(upgrade
        .max_message_size(MAX_REQUEST_BYTES)
        .max_frame_size(MAX_REQUEST_BYTES)
        .on_upgrade(move |socket| session(socket, state, stopping)))
}

async fn session(mut socket: WebSocket, state: ServerState, mut stopping: watch::Receiver<bool>) {
    let auth = tokio::select! {
        biased;
        _ = wait_for_stop(&mut stopping) => {
            let _ = timeout(CLOSE_TIMEOUT, socket.send(close(close_code::AWAY, "server_stopping"))).await;
            return;
        }
        auth = timeout(AUTH_TIMEOUT, first_message(&mut socket)) => auth,
    };
    let cursor = match auth {
        Ok(Some(Ok(frame))) => match decode(frame) {
            Ok(WsClientFrame::Auth {
                token,
                chat_id,
                after_seq,
            }) if state.authenticates(&token)
                && chat_id.as_deref().is_none_or(valid_chat)
                && valid_cursor(after_seq) =>
            {
                Cursor::new(chat_id, after_seq)
            }
            Err("invalid_json") => return reject(&mut socket, "invalid_json").await,
            _ => return reject(&mut socket, "invalid_auth_frame").await,
        },
        Err(_) => return reject(&mut socket, "auth_timeout").await,
        Ok(None | Some(Err(_))) => return,
    };

    // Subscribe before the first SQLite read. Broadcasts only signal that
    // there may be new durable rows, including when the receiver has lagged.
    let wakeups = state.core().subscribe_wakeups();
    let subscription = state.subscription();
    let (tx, rx) = mpsc::channel(QUEUE_CAPACITY);
    let (mut sink, mut stream) = socket.split();
    let result = tokio::select! {
        biased;
        _ = wait_for_stop(&mut stopping) => Err(Disconnect::Stopping),
        result = write_frames(&mut sink, rx) => result,
        result = read_frames(&mut stream, &state, &subscription, &tx, cursor, wakeups) => result,
    };
    drop(subscription);

    // Writer and reader have stopped. Only this branch now owns the sink.
    let _ = timeout(CLOSE_TIMEOUT, async {
        match result {
            Ok(()) => sink.flush().await,
            Err(Disconnect::Stopping) => {
                sink.send(close(close_code::AWAY, "server_stopping")).await
            }
            Err(Disconnect::QueueFull) => {
                sink.send(close(close_code::AGAIN, "send_queue_full")).await
            }
            Err(Disconnect::Transport) => sink.send(close(close_code::ERROR, "send_failed")).await,
            Err(Disconnect::EventRead(error)) => {
                sink.send(encode(error_frame(error))?).await?;
                sink.send(close(close_code::ERROR, "event_read_failed"))
                    .await
            }
        }
    })
    .await;
}

async fn first_message(socket: &mut WebSocket) -> Option<Result<Message, axum::Error>> {
    loop {
        match socket.recv().await {
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_))) => return None,
            message => return message,
        }
    }
}

async fn reject(socket: &mut WebSocket, reason: &'static str) {
    let _ = timeout(CLOSE_TIMEOUT, async {
        let frame = WsServerFrame::Error {
            code: Some("unauthorized".into()),
            reason: Some(reason.into()),
            message: None,
        };
        socket.send(encode(frame)?).await?;
        socket.send(close(4001, "unauthorized")).await
    })
    .await;
}

fn close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

enum OutgoingFrame {
    Typed(WsServerFrame),
    Raw(serde_json::Value),
}

fn encode(frame: WsServerFrame) -> Result<Message, axum::Error> {
    serde_json::to_string(&frame)
        .map(|json| Message::Text(json.into()))
        .map_err(axum::Error::new)
}

fn encode_outgoing(frame: OutgoingFrame) -> Result<Message, axum::Error> {
    match frame {
        OutgoingFrame::Typed(typed) => encode(typed),
        OutgoingFrame::Raw(raw) => serde_json::to_string(&raw)
            .map(|json| Message::Text(json.into()))
            .map_err(axum::Error::new),
    }
}

fn decode(message: Message) -> Result<WsClientFrame, &'static str> {
    let result = match message {
        Message::Text(text) => serde_json::from_str(text.as_str()),
        Message::Binary(bytes) => serde_json::from_slice(&bytes),
        _ => return Err("invalid_frame"),
    };
    result.map_err(|error| {
        if error.is_syntax() || error.is_eof() {
            "invalid_json"
        } else {
            "invalid_frame"
        }
    })
}

fn protocol_error(code: &'static str) -> WsServerFrame {
    error_frame(ApiError::new(StatusCode::BAD_REQUEST, code))
}

fn error_frame(error: ApiError) -> WsServerFrame {
    WsServerFrame::Error {
        code: Some(error.code.into()),
        reason: None,
        message: error.message,
    }
}

enum Disconnect {
    Stopping,
    QueueFull,
    Transport,
    EventRead(ApiError),
}

type ConnectionResult = Result<(), Disconnect>;

async fn write_frames(
    sink: &mut SplitSink<WebSocket, Message>,
    mut rx: mpsc::Receiver<OutgoingFrame>,
) -> ConnectionResult {
    while let Some(frame) = rx.recv().await {
        let message = encode_outgoing(frame).map_err(|_| Disconnect::Transport)?;
        match timeout(WRITE_TIMEOUT, sink.send(message)).await {
            Ok(Ok(())) => {}
            _ => return Err(Disconnect::Transport),
        }
    }
    Ok(())
}

fn queue(tx: &mpsc::Sender<OutgoingFrame>, frame: WsServerFrame) -> ConnectionResult {
    queue_outgoing(tx, OutgoingFrame::Typed(frame))
}

fn queue_outgoing(tx: &mpsc::Sender<OutgoingFrame>, frame: OutgoingFrame) -> ConnectionResult {
    tx.try_send(frame).map_err(|error| match error {
        mpsc::error::TrySendError::Full(_) => Disconnect::QueueFull,
        mpsc::error::TrySendError::Closed(_) => Disconnect::Transport,
    })
}

struct Cursor {
    chat_id: Option<String>,
    queued_seq: u64,
    pending: bool,
}

impl Cursor {
    fn new(chat_id: Option<String>, after_seq: u64) -> Self {
        Self {
            chat_id,
            queued_seq: after_seq,
            pending: true,
        }
    }
}

async fn acknowledge_subscription(
    state: &ServerState,
    subscription: &Subscription,
    tx: &mpsc::Sender<OutgoingFrame>,
    cursor: &Cursor,
    auth: bool,
    warm: bool,
) -> ConnectionResult {
    let mut active_model = state
        .core()
        .active_model_for_chat(cursor.chat_id.as_deref())
        .await;
    if active_model.is_err() && cursor.chat_id.is_some() {
        active_model = state.core().active_model_for_chat(None).await;
    }
    let active_model = active_model.ok();
    let chat_id = cursor.chat_id.clone();
    let after_seq = cursor.queued_seq;
    subscription.replace(chat_id.as_deref());
    let reply = if auth {
        WsServerFrame::AuthOk {
            chat_id,
            after_seq,
            active_model,
        }
    } else {
        WsServerFrame::Subscribed {
            chat_id,
            after_seq,
            active_model,
        }
    };
    queue(tx, reply)?;
    if warm && let Some(chat_id) = &cursor.chat_id {
        state.warm_chat(chat_id.clone());
    }
    Ok(())
}

async fn read_frames(
    stream: &mut SplitStream<WebSocket>,
    state: &ServerState,
    subscription: &Subscription,
    tx: &mpsc::Sender<OutgoingFrame>,
    mut cursor: Cursor,
    mut wakeups: broadcast::Receiver<()>,
) -> ConnectionResult {
    acknowledge_subscription(state, subscription, tx, &cursor, true, true).await?;
    loop {
        tokio::select! {
            incoming = stream.next() => match incoming {
                None | Some(Ok(Message::Close(_))) => return Ok(()),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {},
                Some(Ok(message)) => match decode(message) {
                    Ok(frame) => handle_frame(state, subscription, tx, &mut cursor, frame).await?,
                    Err(code) => queue(tx, protocol_error(code))?,
                },
                Some(Err(_)) => return Err(Disconnect::Transport),
            },
            wakeup = wakeups.recv(), if !cursor.pending => {
                if wakeup == Err(broadcast::error::RecvError::Closed) {
                    return Err(Disconnect::Stopping);
                }
                cursor.pending = true;
            },
            permits = timeout(WRITE_TIMEOUT, tx.reserve_many(PAGE_SIZE)), if cursor.pending => {
                // Reserve one page before reading. Long replays can then drain at
                // socket speed without overflowing a healthy client's queue.
                let permits = permits.map_err(|_| Disconnect::QueueFull)?
                    .map_err(|_| Disconnect::Transport)?;
                let page = state.core().list_events(cursor.chat_id.as_deref(), cursor.queued_seq, PAGE_SIZE)
                    .await.map_err(|error| Disconnect::EventRead(error.into()))?;
                cursor.pending = page.events.len() == PAGE_SIZE;
                for (permit, event) in permits.zip(page.events) {
                    let ChatEventRecord { seq, chat_id, turn_id, kind, payload, created_at } = event;
                    permit.send(OutgoingFrame::Typed(WsServerFrame::Event {
                        seq,
                        chat_id,
                        turn_id,
                        kind,
                        payload,
                        created_at,
                    }));
                    // This is a per-connection enqueue cursor. On disconnect,
                    // the client resumes from the last event it actually consumed.
                    cursor.queued_seq = seq;
                }
            },
        }
    }
}

async fn handle_frame(
    state: &ServerState,
    subscription: &Subscription,
    tx: &mpsc::Sender<OutgoingFrame>,
    cursor: &mut Cursor,
    frame: WsClientFrame,
) -> ConnectionResult {
    let reply = match frame {
        WsClientFrame::Auth { .. } => protocol_error("invalid_frame"),
        WsClientFrame::Ping => WsServerFrame::Pong {
            ts: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .ok()
                .and_then(|elapsed| elapsed.as_millis().try_into().ok()),
        },
        WsClientFrame::Subscribe { chat_id, after_seq } => {
            if !chat_id.as_deref().is_none_or(valid_chat) || !valid_cursor(after_seq) {
                return queue(tx, protocol_error("invalid_frame"));
            }
            let warm = chat_id != cursor.chat_id;
            *cursor = Cursor::new(chat_id, after_seq);
            return acknowledge_subscription(state, subscription, tx, cursor, false, warm).await;
        }
        WsClientFrame::ChatSend { chat_id, message } => {
            let chat_id = chat_id
                .or_else(|| cursor.chat_id.clone())
                .unwrap_or_else(|| DEFAULT_CHAT.into());
            let client_msg_id = message.client_msg_id.clone();
            let input = SendChatInput {
                chat_id: chat_id.clone(),
                channel: CHANNEL.into(),
                external_thread_id: None,
                message,
            };
            if validate_send(&input).is_err() {
                return queue(tx, protocol_error("invalid_frame"));
            }
            if state.threads().is_stopping(&chat_id) {
                return queue(
                    tx,
                    error_frame(ApiError::new(StatusCode::CONFLICT, "thread_stopping")),
                );
            }
            match state.core().enqueue_turn(input).await {
                Ok(response) => {
                    queue(
                        tx,
                        WsServerFrame::Ack {
                            client_msg_id: Some(client_msg_id),
                            turn_id: response.turn_id,
                            duplicate: response.duplicate,
                        },
                    )?;
                    if cursor
                        .chat_id
                        .as_deref()
                        .is_some_and(|subscribed| subscribed != chat_id)
                    {
                        *cursor = Cursor::new(Some(chat_id), 0);
                        return acknowledge_subscription(
                            state,
                            subscription,
                            tx,
                            cursor,
                            false,
                            true,
                        )
                        .await;
                    }
                    return Ok(());
                }
                Err(error) => error_frame(error.into()),
            }
        }
        WsClientFrame::ChatCancel { chat_id, turn_id } => {
            let chat_id = chat_id.as_deref();
            let turn_id = turn_id.as_deref();
            if validate_cancel(chat_id, turn_id).is_err() {
                return queue(tx, protocol_error("invalid_frame"));
            }
            match state
                .core()
                .cancel_turn(chat_id, turn_id, cursor.chat_id.as_deref())
                .await
            {
                Ok((resolved_chat, result)) => WsServerFrame::ChatCancelOk {
                    chat_id: Some(resolved_chat),
                    turn_id: result.turn_id,
                    cancelled: result.cancelled,
                },
                Err(error) => error_frame(error.into()),
            }
        }
        WsClientFrame::Correction(mut input) => {
            if validate_correction(&input).is_err() {
                return queue(tx, protocol_error("invalid_frame"));
            }
            input.chat_id.get_or_insert_with(|| {
                cursor
                    .chat_id
                    .clone()
                    .unwrap_or_else(|| DEFAULT_CHAT.into())
            });
            match state.core().save_correction(input).await {
                Ok(correction) => WsServerFrame::CorrectionOk { correction },
                Err(error) => error_frame(error.into()),
            }
        }
        WsClientFrame::WorkerKeep {
            terminal_id,
            work_id,
            reason: _,
        } => {
            let value = match worker_http::keep_worker_ws(state, terminal_id, work_id).await {
                Ok(ok) | Err(ok) => ok,
            };
            return queue_outgoing(tx, OutgoingFrame::Raw(value));
        }
        WsClientFrame::ProposalAction {
            proposal_id,
            action,
            edited_content,
        } => {
            let value = match worker_http::proposal_action_ws(
                state,
                proposal_id,
                action,
                edited_content,
            )
            .await
            {
                Ok(ok) | Err(ok) => ok,
            };
            return queue_outgoing(tx, OutgoingFrame::Raw(value));
        }
    };
    queue(tx, reply)
}
