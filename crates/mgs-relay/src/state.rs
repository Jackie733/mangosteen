use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use tokio::sync::{mpsc, watch};

use crate::config::RelayConfig;
use crate::protocol::{
    RelayStats, RelayToRuntimeMessage, sanitize_close_code, sanitize_close_reason,
};

/// Bounded per-connection outbound queue capacity.
/// Keeping data frames and Close commands on the same FIFO channel guarantees that
/// frames sent immediately before `session_close` (e.g. `auth_revoked` + close 4001)
/// are delivered in strict order.
pub(crate) const CONNECTION_CHANNEL_CAPACITY: usize = 512;

/// Commands delivered in FIFO order to a connection's dedicated WebSocket writer task.
#[derive(Debug)]
pub(crate) enum WsCommand {
    Text(String),
    Binary(Vec<u8>),
    Close { code: u16, reason: String },
}

/// Handle to a live runtime or client WebSocket writer queue.
#[derive(Debug, Clone)]
pub(crate) struct ConnHandle {
    pub(crate) conn_id: u64,
    tx: mpsc::Sender<WsCommand>,
}

impl ConnHandle {
    pub(crate) fn new(conn_id: u64, tx: mpsc::Sender<WsCommand>) -> Self {
        Self { conn_id, tx }
    }

    pub(crate) fn try_send_text(&self, text: String) -> bool {
        self.tx.try_send(WsCommand::Text(text)).is_ok()
    }

    pub(crate) async fn send_text(&self, text: String) -> bool {
        self.tx.send(WsCommand::Text(text)).await.is_ok()
    }

    pub(crate) async fn send_binary(&self, data: Vec<u8>) -> bool {
        self.tx.send(WsCommand::Binary(data)).await.is_ok()
    }

    pub(crate) fn send_close(&self, code: u16, reason: impl AsRef<str>) {
        let _ = self.tx.try_send(WsCommand::Close {
            code: sanitize_close_code(Some(code)),
            reason: sanitize_close_reason(reason.as_ref()),
        });
    }
}

#[derive(Default)]
struct Registry {
    runtimes: HashMap<String, ConnHandle>,
    clients: HashMap<String, HashMap<String, ConnHandle>>,
}

struct RelayStateInner {
    config: RelayConfig,
    next_conn_id: AtomicU64,
    registry: RwLock<Registry>,
    shutdown_tx: watch::Sender<bool>,
}

/// Shared, cheaply cloneable state for the Mangosteen Blind Relay.
#[derive(Clone)]
pub struct RelayState {
    inner: Arc<RelayStateInner>,
}

/// Outcome of attempting to register a newly upgraded client WebSocket.
pub(crate) enum RegisterClientOutcome {
    Registered { runtime: ConnHandle },
    RuntimeOffline,
    TooManySessions,
}

impl RelayState {
    /// Construct a new empty relay state with the given configuration.
    pub fn new(config: RelayConfig) -> Self {
        let (shutdown_tx, _) = watch::channel(false);
        Self {
            inner: Arc::new(RelayStateInner {
                config,
                next_conn_id: AtomicU64::new(1),
                registry: RwLock::new(Registry::default()),
                shutdown_tx,
            }),
        }
    }

    /// Access the immutable relay configuration.
    pub fn config(&self) -> &RelayConfig {
        &self.inner.config
    }

    /// Return current live mailbox and client session counts.
    pub fn stats(&self) -> RelayStats {
        let reg = self
            .inner
            .registry
            .read()
            .expect("relay registry lock poisoned");
        let active_client_sessions = reg.clients.values().map(HashMap::len).sum();
        RelayStats {
            online_mailboxes: reg.runtimes.len(),
            active_client_sessions,
        }
    }

    /// Check whether a runtime is currently connected for `mailbox_id`.
    pub fn is_mailbox_online(&self, mailbox_id: &str) -> bool {
        let reg = self
            .inner
            .registry
            .read()
            .expect("relay registry lock poisoned");
        reg.runtimes.contains_key(mailbox_id)
    }

    /// Check the current number of active client sessions for `mailbox_id`.
    pub fn client_session_count(&self, mailbox_id: &str) -> usize {
        let reg = self
            .inner
            .registry
            .read()
            .expect("relay registry lock poisoned");
        reg.clients.get(mailbox_id).map_or(0, HashMap::len)
    }

    /// Trigger graceful shutdown across all connected runtimes and clients.
    pub fn shutdown(&self) {
        let _ = self.inner.shutdown_tx.send(true);
        let (runtimes, clients) = {
            let mut reg = self
                .inner
                .registry
                .write()
                .expect("relay registry lock poisoned");
            let runtimes: Vec<ConnHandle> = reg.runtimes.drain().map(|(_, rt)| rt).collect();
            let clients: Vec<ConnHandle> = reg
                .clients
                .drain()
                .flat_map(|(_, map)| map.into_values())
                .collect();
            (runtimes, clients)
        };
        for c in clients {
            c.send_close(1001, "server shutting down");
        }
        for rt in runtimes {
            rt.send_close(1001, "server shutting down");
        }
    }

    pub(crate) fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.inner.shutdown_tx.subscribe()
    }

    pub(crate) fn next_conn_id(&self) -> u64 {
        self.inner.next_conn_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Register a runtime for `mailbox_id`, returning any previously registered runtime to close.
    pub(crate) fn register_runtime(
        &self,
        mailbox_id: &str,
        handle: ConnHandle,
    ) -> Option<ConnHandle> {
        let mut reg = self
            .inner
            .registry
            .write()
            .expect("relay registry lock poisoned");
        reg.runtimes.insert(mailbox_id.to_string(), handle)
    }

    /// Remove a runtime if it is still the active connection for `mailbox_id`.
    /// Returns all client handles that belonged to this mailbox so they can be closed with 1013.
    pub(crate) fn unregister_runtime_if_current(
        &self,
        mailbox_id: &str,
        conn_id: u64,
    ) -> Vec<ConnHandle> {
        let mut reg = self
            .inner
            .registry
            .write()
            .expect("relay registry lock poisoned");
        let is_current = reg
            .runtimes
            .get(mailbox_id)
            .is_some_and(|rt| rt.conn_id == conn_id);
        if !is_current {
            return Vec::new();
        }
        reg.runtimes.remove(mailbox_id);
        reg.clients
            .remove(mailbox_id)
            .map(|map| map.into_values().collect())
            .unwrap_or_default()
    }

    /// Register a newly opened client WebSocket for `mailbox_id` and `session_id`.
    pub(crate) fn register_client(
        &self,
        mailbox_id: &str,
        session_id: &str,
        handle: ConnHandle,
    ) -> RegisterClientOutcome {
        let mut reg = self
            .inner
            .registry
            .write()
            .expect("relay registry lock poisoned");
        let Some(runtime) = reg.runtimes.get(mailbox_id).cloned() else {
            return RegisterClientOutcome::RuntimeOffline;
        };
        let entry = reg.clients.entry(mailbox_id.to_string()).or_default();
        if entry.len() >= self.inner.config.max_sessions_per_mailbox {
            if entry.is_empty() {
                reg.clients.remove(mailbox_id);
            }
            return RegisterClientOutcome::TooManySessions;
        }
        entry.insert(session_id.to_string(), handle);
        RegisterClientOutcome::Registered { runtime }
    }

    /// Look up the active runtime handle for `mailbox_id`.
    pub(crate) fn get_runtime(&self, mailbox_id: &str) -> Option<ConnHandle> {
        let reg = self
            .inner
            .registry
            .read()
            .expect("relay registry lock poisoned");
        reg.runtimes.get(mailbox_id).cloned()
    }

    /// Look up an active client handle for `(mailbox_id, session_id)`.
    pub(crate) fn get_client(&self, mailbox_id: &str, session_id: &str) -> Option<ConnHandle> {
        let reg = self
            .inner
            .registry
            .read()
            .expect("relay registry lock poisoned");
        reg.clients
            .get(mailbox_id)
            .and_then(|map| map.get(session_id))
            .cloned()
    }

    /// Remove a client session from the registry and optionally notify the active runtime.
    /// Returns the removed client handle if it existed.
    pub(crate) fn remove_client(
        &self,
        mailbox_id: &str,
        session_id: &str,
        notify_runtime: bool,
        code: Option<u16>,
        reason: Option<String>,
    ) -> Option<ConnHandle> {
        let (removed, runtime) = {
            let mut reg = self
                .inner
                .registry
                .write()
                .expect("relay registry lock poisoned");
            let removed = if let Some(map) = reg.clients.get_mut(mailbox_id) {
                let c = map.remove(session_id);
                if map.is_empty() {
                    reg.clients.remove(mailbox_id);
                }
                c
            } else {
                None
            };
            let runtime = if removed.is_some() && notify_runtime {
                reg.runtimes.get(mailbox_id).cloned()
            } else {
                None
            };
            (removed, runtime)
        };

        if let Some(rt) = runtime {
            let msg = RelayToRuntimeMessage::SessionClose {
                session_id,
                code,
                reason,
            };
            if let Ok(json) = serde_json::to_string(&msg) {
                let _ = rt.try_send_text(json);
            }
        }

        removed
    }
}
