use std::collections::{BTreeSet, HashMap};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use herdr_bot_core::CoreHandle;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::http;

#[derive(Clone)]
pub(crate) struct ServerState(Arc<Inner>);

struct Inner {
    core: CoreHandle,
    token_digest: [u8; 32],
    generation: u64,
    stopping: watch::Sender<bool>,
    next_connection_id: AtomicU64,
    subscriptions: Mutex<HashMap<u64, String>>,
}

impl ServerState {
    pub(crate) fn new(core: CoreHandle, token: &str, generation: u64) -> Self {
        Self(Arc::new(Inner {
            core,
            token_digest: Sha256::digest(token).into(),
            generation,
            stopping: watch::Sender::new(false),
            next_connection_id: AtomicU64::new(0),
            subscriptions: Mutex::new(HashMap::new()),
        }))
    }

    pub(crate) fn core(&self) -> &CoreHandle {
        &self.0.core
    }

    pub(crate) fn generation(&self) -> u64 {
        self.0.generation
    }

    pub(crate) fn authenticates(&self, token: &str) -> bool {
        let candidate: [u8; 32] = Sha256::digest(token).into();
        bool::from(self.0.token_digest.ct_eq(&candidate)) && !token.is_empty()
    }

    pub(crate) fn stopping(&self) -> watch::Receiver<bool> {
        self.0.stopping.subscribe()
    }

    pub(crate) fn subscription(&self) -> Subscription {
        Subscription {
            state: self.clone(),
            id: self.0.next_connection_id.fetch_add(1, Ordering::Relaxed),
        }
    }

    pub(crate) fn subscribed_chat_ids(&self) -> Vec<String> {
        self.0
            .subscriptions
            .lock()
            .expect("subscription registry poisoned")
            .values()
            .cloned()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    pub(crate) fn warm_chat(&self, chat_id: String) {
        let mut stopping = self.stopping();
        let core = self.core().clone();
        tokio::spawn(async move {
            // Keep the receiver alive until this background task finishes.
            tokio::select! {
                biased;
                _ = wait_for_stop(&mut stopping) => {},
                _ = core.warm_chat(&chat_id) => {},
            }
        });
    }
}

pub(crate) struct Subscription {
    state: ServerState,
    id: u64,
}

impl Subscription {
    pub(crate) fn replace(&self, chat_id: Option<&str>) {
        let mut subscriptions = self
            .state
            .0
            .subscriptions
            .lock()
            .expect("subscription registry poisoned");
        if let Some(chat_id) = chat_id {
            subscriptions.insert(self.id, chat_id.to_owned());
        } else {
            subscriptions.remove(&self.id);
        }
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.replace(None);
    }
}

pub(crate) async fn wait_for_stop(stopping: &mut watch::Receiver<bool>) {
    let _ = stopping.wait_for(|stopping| *stopping).await;
}

pub(crate) async fn serve(
    listener: TcpListener,
    state: ServerState,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let stopping = state.0.stopping.clone();
    let result = axum::serve(listener, http::router(state))
        .with_graceful_shutdown({
            let stopping = stopping.clone();
            async move {
                shutdown.await;
                stopping.send_replace(true);
            }
        })
        .await;

    // Axum drains HTTP requests but does not join upgraded connections. Each
    // upgrade and warmup owns a receiver until it has released the core handle.
    stopping.send_replace(true);
    stopping.closed().await;
    result
}
