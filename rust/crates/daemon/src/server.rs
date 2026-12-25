use std::collections::{BTreeSet, HashMap};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use herdr_bot_core::{CoreConfig, CoreHandle};
use herdr_bot_worker::dispatcher::DispatcherOptions;
use herdr_bot_worker::run_store::RunStoreOptions;
use herdr_bot_worker::supervisor::RunSupervisorOptions;
use herdr_bot_worker::{
    CliHcClient, HcClient, RunStore, RunSupervisor, WorkerControlPlane, WorkerDispatcher,
};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::hook_listener::HookListenerGuard;
use crate::http;
use crate::threads::ThreadManager;

#[derive(Clone)]
pub(crate) struct ServerState(Arc<Inner>);

struct Inner {
    core: CoreHandle,
    core_config: CoreConfig,
    control_plane: WorkerControlPlane,
    supervisor: RunSupervisor,
    threads: ThreadManager,
    token_digest: [u8; 32],
    generation: u64,
    stopping: watch::Sender<bool>,
    next_connection_id: AtomicU64,
    subscriptions: Mutex<HashMap<u64, String>>,
}

impl ServerState {
    pub(crate) fn new(core: CoreHandle, config: &CoreConfig, token: &str, generation: u64) -> Self {
        Self::with_hc(
            core,
            config,
            Arc::new(CliHcClient::default()),
            token,
            generation,
        )
    }

    pub(crate) fn with_hc(
        core: CoreHandle,
        config: &CoreConfig,
        hc: Arc<dyn HcClient>,
        token: &str,
        generation: u64,
    ) -> Self {
        let secrets = vec![token.to_owned()];
        let notify_core = core.clone();
        let run_store = RunStore::new(
            core.db(),
            RunStoreOptions {
                secrets: secrets.clone(),
                notify: Some(Arc::new(move || notify_core.notify_wakeups())),
                ..Default::default()
            },
        );
        let mut dispatcher_opts = DispatcherOptions::new(config.state_dir.clone());
        dispatcher_opts.config_dir = Some(config.config_dir.clone());
        let dispatcher = WorkerDispatcher::new(run_store, Arc::clone(&hc), dispatcher_opts);
        let control_plane = WorkerControlPlane::new(dispatcher.clone());
        let wake_core = core.clone();
        let supervisor = RunSupervisor::new(
            dispatcher,
            RunSupervisorOptions::new(Arc::new(move |bot_id, _turn_id| {
                wake_core.wake_summary_turns(bot_id);
            })),
        );
        let threads = ThreadManager::new(
            core.db(),
            core.clone(),
            hc,
            config.config_dir.clone(),
            config.state_dir.clone(),
            config.env.clone(),
            secrets,
        );

        Self(Arc::new(Inner {
            core,
            core_config: config.clone(),
            control_plane,
            supervisor,
            threads,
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

    pub(crate) fn control_plane(&self) -> &WorkerControlPlane {
        &self.0.control_plane
    }

    pub(crate) fn supervisor(&self) -> &RunSupervisor {
        &self.0.supervisor
    }

    pub(crate) fn threads(&self) -> &ThreadManager {
        &self.0.threads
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
    let supervisor = state.supervisor().clone();
    let supervisor_rx = state.stopping();
    let supervisor_task = tokio::spawn(async move {
        supervisor.run_until(supervisor_rx).await;
    });

    let hook_task = match HookListenerGuard::bind(&state.0.core_config.state_dir).await {
        Ok(hook_guard) => {
            let hook_db = state.core().db();
            let hook_cfg = state.0.core_config.clone();
            let hook_rx = state.stopping();
            Some(tokio::spawn(async move {
                hook_guard.run(hook_db, hook_cfg, hook_rx).await;
            }))
        }
        Err(err)
            if err.kind() == std::io::ErrorKind::InvalidInput
                && err.to_string().contains("SUN_LEN") =>
        {
            eprintln!(
                "[herdr-botd] Skipping botd.sock hook listener (state_dir path exceeds Unix socket length limit): {err}"
            );
            None
        }
        Err(err) => return Err(err),
    };

    let result = axum::serve(listener, http::router(state))
        .with_graceful_shutdown({
            let stopping = stopping.clone();
            async move {
                shutdown.await;
                stopping.send_replace(true);
            }
        })
        .await;

    // Axum drains HTTP requests but does not join upgraded connections or background loops.
    stopping.send_replace(true);
    let _ = supervisor_task.await;
    if let Some(hook_task) = hook_task {
        let _ = hook_task.await;
    }
    stopping.closed().await;
    result
}
