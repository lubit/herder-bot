use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio::time::{Instant, MissedTickBehavior, interval, sleep, timeout};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

use crate::client::detect_live_endpoint;
use crate::types::{ChatEventRecord, EndpointFile, ModelSelection, WsClientFrame, WsServerFrame};

const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
const PING_INTERVAL: Duration = Duration::from_secs(30);
const PONG_TIMEOUT: Duration = Duration::from_secs(15);
const INITIAL_BACKOFF: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsConnectionState {
    Connecting,
    Connected,
    Reconnecting,
    Closed,
}

#[derive(Debug, Clone)]
pub enum WsMessage {
    State(WsConnectionState),
    ModelSync {
        chat_id: Option<String>,
        active: ModelSelection,
    },
    Event {
        generation: u64,
        event: ChatEventRecord,
    },
    EndpointUpdated(EndpointFile),
}

#[derive(Debug, Clone)]
pub enum WsCommand {
    Subscribe {
        chat_id: String,
        after_seq: u64,
        generation: u64,
    },
    Cancel {
        chat_id: String,
        turn_id: Option<String>,
    },
    Shutdown,
}

/// Thread-safe per-chat monotonic sequence tracker shared between the WebSocket
/// stream and the HTTP polling fallback so reconnections and dual delivery never
/// drop or duplicate a single event.
#[derive(Debug, Clone)]
pub struct SeqDeduplicator {
    inner: Arc<Mutex<SeqState>>,
}

#[derive(Debug)]
struct SeqState {
    chat_id: String,
    last_seq: u64,
    generation: u64,
}

impl SeqDeduplicator {
    pub fn new(chat_id: impl Into<String>, initial_seq: u64) -> Self {
        Self {
            inner: Arc::new(Mutex::new(SeqState {
                chat_id: chat_id.into(),
                last_seq: initial_seq,
                generation: 1,
            })),
        }
    }

    pub fn snapshot(&self) -> (String, u64) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        (guard.chat_id.clone(), guard.last_seq)
    }

    pub fn generation(&self) -> u64 {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation
    }

    pub fn last_seq(&self) -> u64 {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).last_seq
    }

    pub fn chat_id(&self) -> String {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .chat_id
            .clone()
    }

    /// Switches to a new chat thread (or epoch watermark) and advances the subscription generation.
    pub fn switch_chat(&self, chat_id: impl Into<String>, after_seq: u64) -> u64 {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.chat_id = chat_id.into();
        guard.last_seq = after_seq;
        guard.generation = guard.generation.saturating_add(1);
        guard.generation
    }

    /// Accepts an event iff it belongs to the active chat and has a strictly greater `seq`,
    /// returning the subscription generation under which it was accepted.
    pub fn accept_with_generation(&self, chat_id: &str, seq: u64) -> Option<u64> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.chat_id != chat_id || seq <= guard.last_seq {
            return None;
        }
        guard.last_seq = seq;
        Some(guard.generation)
    }

    /// Accepts an event iff it belongs to the active chat and has a strictly greater `seq`.
    pub fn accept(&self, chat_id: &str, seq: u64) -> bool {
        self.accept_with_generation(chat_id, seq).is_some()
    }
}

pub struct WsHandle {
    cmd_tx: mpsc::UnboundedSender<WsCommand>,
    pub dedup: SeqDeduplicator,
}

impl WsHandle {
    pub fn subscribe(&self, chat_id: String, after_seq: u64) -> u64 {
        let generation = self.dedup.switch_chat(chat_id.clone(), after_seq);
        let _ = self.cmd_tx.send(WsCommand::Subscribe {
            chat_id,
            after_seq,
            generation,
        });
        generation
    }

    pub fn cancel(&self, chat_id: String, turn_id: Option<String>) {
        let _ = self.cmd_tx.send(WsCommand::Cancel { chat_id, turn_id });
    }

    pub fn shutdown(&self) {
        let _ = self.cmd_tx.send(WsCommand::Shutdown);
    }
}

pub fn spawn_ws_client(
    state_dir: PathBuf,
    initial_endpoint: EndpointFile,
    dedup: SeqDeduplicator,
) -> (WsHandle, mpsc::UnboundedReceiver<WsMessage>) {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let (msg_tx, msg_rx) = mpsc::unbounded_channel();
    let task_dedup = dedup.clone();

    tokio::spawn(async move {
        run_ws_supervisor(state_dir, initial_endpoint, task_dedup, cmd_rx, msg_tx).await;
    });

    (WsHandle { cmd_tx, dedup }, msg_rx)
}

async fn run_ws_supervisor(
    state_dir: PathBuf,
    mut endpoint: EndpointFile,
    dedup: SeqDeduplicator,
    mut cmd_rx: mpsc::UnboundedReceiver<WsCommand>,
    msg_tx: mpsc::UnboundedSender<WsMessage>,
) {
    let mut backoff = INITIAL_BACKOFF;
    let mut first_attempt = true;

    loop {
        if msg_tx.is_closed() {
            return;
        }
        let state = if first_attempt {
            WsConnectionState::Connecting
        } else {
            WsConnectionState::Reconnecting
        };
        let _ = msg_tx.send(WsMessage::State(state));

        if !first_attempt
            && let Some(fresh) = detect_live_endpoint(&state_dir).await
            && fresh != endpoint
        {
            endpoint = fresh.clone();
            let _ = msg_tx.send(WsMessage::EndpointUpdated(fresh));
        }
        first_attempt = false;

        match run_single_connection(&endpoint, &dedup, &mut cmd_rx, &msg_tx).await {
            ConnectionExit::Shutdown => {
                let _ = msg_tx.send(WsMessage::State(WsConnectionState::Closed));
                return;
            }
            ConnectionExit::Disconnected { was_connected } => {
                if was_connected {
                    backoff = INITIAL_BACKOFF;
                }
                let _ = msg_tx.send(WsMessage::State(WsConnectionState::Reconnecting));
                // Wait for backoff while remaining responsive to Shutdown or Subscribe commands.
                let wait = sleep(backoff);
                tokio::pin!(wait);
                loop {
                    tokio::select! {
                        () = &mut wait => break,
                        cmd = cmd_rx.recv() => match cmd {
                            None | Some(WsCommand::Shutdown) => {
                                let _ = msg_tx.send(WsMessage::State(WsConnectionState::Closed));
                                return;
                            }
                            Some(WsCommand::Subscribe { generation, .. }) => {
                                if dedup.generation() == generation {
                                    backoff = INITIAL_BACKOFF;
                                    break;
                                }
                            }
                            Some(WsCommand::Cancel { .. }) => {
                                // HTTP cancel handles cancellation when WS is offline.
                            }
                        }
                    }
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
            }
        }
    }
}

enum ConnectionExit {
    Shutdown,
    Disconnected { was_connected: bool },
}

async fn run_single_connection(
    endpoint: &EndpointFile,
    dedup: &SeqDeduplicator,
    cmd_rx: &mut mpsc::UnboundedReceiver<WsCommand>,
    msg_tx: &mpsc::UnboundedSender<WsMessage>,
) -> ConnectionExit {
    let url = format!("ws://127.0.0.1:{}/v1/ws", endpoint.port);
    let Ok(Ok((ws_stream, _))) = timeout(AUTH_TIMEOUT, connect_async(&url)).await else {
        return ConnectionExit::Disconnected {
            was_connected: false,
        };
    };

    let (mut sink, mut stream) = ws_stream.split();
    let (chat_id, after_seq) = dedup.snapshot();
    let auth_frame = WsClientFrame::Auth {
        token: endpoint.token.clone(),
        chat_id: Some(chat_id),
        after_seq,
    };
    let Ok(auth_json) = serde_json::to_string(&auth_frame) else {
        return ConnectionExit::Disconnected {
            was_connected: false,
        };
    };
    if sink.send(Message::Text(auth_json.into())).await.is_err() {
        return ConnectionExit::Disconnected {
            was_connected: false,
        };
    }

    // Wait for `auth_ok` within AUTH_TIMEOUT.
    let auth_deadline = Instant::now() + AUTH_TIMEOUT;
    loop {
        let remaining = auth_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return ConnectionExit::Disconnected {
                was_connected: false,
            };
        }
        let next = timeout(remaining, stream.next()).await;
        let Ok(Some(Ok(message))) = next else {
            return ConnectionExit::Disconnected {
                was_connected: false,
            };
        };
        if let Message::Text(text) = message {
            if let Ok(frame) = serde_json::from_str::<WsServerFrame>(text.as_str()) {
                match frame {
                    WsServerFrame::AuthOk {
                        chat_id,
                        active_model,
                        ..
                    } => {
                        let _ = msg_tx.send(WsMessage::State(WsConnectionState::Connected));
                        if let Some(active) = active_model {
                            let _ = msg_tx.send(WsMessage::ModelSync { chat_id, active });
                        }
                        break;
                    }
                    WsServerFrame::Error { .. } => {
                        return ConnectionExit::Disconnected {
                            was_connected: false,
                        };
                    }
                    _ => {}
                }
            }
        } else if matches!(message, Message::Close(_)) {
            return ConnectionExit::Disconnected {
                was_connected: false,
            };
        }
    }

    let mut ping_ticker = interval(PING_INTERVAL);
    ping_ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Skip immediate first tick.
    ping_ticker.tick().await;
    let mut awaiting_pong_since: Option<Instant> = None;

    loop {
        let pong_check = async {
            if let Some(sent_at) = awaiting_pong_since {
                let deadline = sent_at + PONG_TIMEOUT;
                let rem = deadline.saturating_duration_since(Instant::now());
                sleep(rem).await;
            } else {
                std::future::pending::<()>().await;
            }
        };

        tokio::select! {
            _ = ping_ticker.tick() => {
                if awaiting_pong_since.is_some() {
                    return ConnectionExit::Disconnected { was_connected: true };
                }
                if let Ok(payload) = serde_json::to_string(&WsClientFrame::Ping) {
                    if sink.send(Message::Text(payload.into())).await.is_err() {
                        return ConnectionExit::Disconnected { was_connected: true };
                    }
                    awaiting_pong_since = Some(Instant::now());
                }
            }
            () = pong_check => {
                // Server stopped replying to heartbeats; force reconnect preserving cursor.
                let _ = sink.close().await;
                return ConnectionExit::Disconnected { was_connected: true };
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    None | Some(WsCommand::Shutdown) => {
                        let _ = sink.close().await;
                        return ConnectionExit::Shutdown;
                    }
                    Some(WsCommand::Subscribe {
                        chat_id,
                        after_seq,
                        generation,
                    }) => {
                        if dedup.generation() != generation {
                            continue;
                        }
                        let effective_after = dedup.last_seq().max(after_seq);
                        if let Ok(payload) = serde_json::to_string(&WsClientFrame::Subscribe {
                            chat_id: Some(chat_id),
                            after_seq: effective_after,
                        }) && sink.send(Message::Text(payload.into())).await.is_err()
                        {
                            return ConnectionExit::Disconnected { was_connected: true };
                        }
                    }
                    Some(WsCommand::Cancel { chat_id, turn_id }) => {
                        if let Ok(payload) = serde_json::to_string(&WsClientFrame::ChatCancel { chat_id: Some(chat_id), turn_id })
                            && sink.send(Message::Text(payload.into())).await.is_err()
                        {
                            return ConnectionExit::Disconnected { was_connected: true };
                        }
                    }
                }
            }
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        // Any valid server traffic proves liveness.
                        awaiting_pong_since = None;
                        if let Ok(frame) = serde_json::from_str::<WsServerFrame>(text.as_str()) {
                            match frame {
                                WsServerFrame::Pong { .. } => {}
                                WsServerFrame::Subscribed {
                                    chat_id,
                                    active_model: Some(active),
                                    ..
                                } => {
                                    let _ = msg_tx.send(WsMessage::ModelSync { chat_id, active });
                                }
                                WsServerFrame::Event { .. } => {
                                    if let Some(event) = frame.into_event()
                                        && let Some(generation) =
                                            dedup.accept_with_generation(&event.chat_id, event.seq)
                                        && msg_tx
                                            .send(WsMessage::Event { generation, event })
                                            .is_err()
                                    {
                                        return ConnectionExit::Shutdown;
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Ping(data))) => {
                        awaiting_pong_since = None;
                        if sink.send(Message::Pong(data)).await.is_err() {
                            return ConnectionExit::Disconnected { was_connected: true };
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        awaiting_pong_since = None;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                        return ConnectionExit::Disconnected { was_connected: true };
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_preserves_cursor_across_reconnect_and_rejects_duplicates() {
        let dedup = SeqDeduplicator::new("default", 10);
        assert_eq!(dedup.generation(), 1);
        assert!(!dedup.accept("default", 9));
        assert!(!dedup.accept("default", 10));
        assert!(!dedup.accept("other-chat", 11));
        assert_eq!(dedup.accept_with_generation("default", 11), Some(1));
        assert_eq!(dedup.last_seq(), 11);
        assert!(!dedup.accept("default", 11));
        assert_eq!(dedup.accept_with_generation("default", 15), Some(1));
        assert_eq!(dedup.snapshot(), ("default".to_string(), 15));

        // Same-chat /clear advances generation & resets watermark cleanly.
        assert_eq!(dedup.switch_chat("default", 15), 2);
        assert_eq!(dedup.accept_with_generation("default", 15), None);
        assert_eq!(dedup.accept_with_generation("default", 16), Some(2));

        // Switching chat resets cursor cleanly to the new thread's baseline and bumps generation.
        assert_eq!(dedup.switch_chat("main:topic-2", 0), 3);
        assert!(!dedup.accept("default", 17));
        assert_eq!(dedup.accept_with_generation("main:topic-2", 1), Some(3));
        assert_eq!(dedup.last_seq(), 1);
    }
}
