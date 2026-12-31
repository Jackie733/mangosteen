//! Typed client event bus and callback contracts (decoupled from Tauri/UI).

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::broadcast;

use crate::deeplink::{DeepLinkResolution, DeepLinkTarget};

pub const DEFAULT_EVENT_BUS_CAPACITY: usize = 1024;

/// Structured log event emitted while provisioning/bootstrapping local, WSL, or SSH Hubs.
/// Wire-compatible with Tauri's `"desktop:provision-log"` payload.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionLogEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    pub line: String,
    pub stream: String,
}

/// Out-of-the-box local runtime bootstrap state snapshot.
/// Wire-compatible with Tauri's `"desktop:oob-state"` payload.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OobStateSnapshot {
    /// `"idle" | "bootstrapping" | "ready" | "error"`
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl Default for OobStateSnapshot {
    fn default() -> Self {
        Self {
            state: "idle".to_string(),
            message: None,
        }
    }
}

/// UI-agnostic client events emitted by background workers (`provisioner`, `registry`,
/// `hub_watcher`, `stream`, `deeplink`) and consumed by Desktop (GPUI) or iOS (`mgs-ffi`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ClientEvent {
    /// Provisioning / bootstrap stdout or stderr log line.
    #[serde(rename_all = "camelCase")]
    ProvisionLog(ProvisionLogEvent),

    /// Out-of-the-box local runtime bootstrap progress update.
    #[serde(rename_all = "camelCase")]
    OobStateChanged(OobStateSnapshot),

    /// Multi-device workspace snapshot changed (replaces `desktop:workspace-changed`).
    #[serde(rename_all = "camelCase")]
    WorkspaceChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },

    /// Deduplicated OS tray / app icon badge count update across online joined sources.
    #[serde(rename_all = "camelCase")]
    BadgeCountChanged {
        attention_count: usize,
        running_count: usize,
    },

    /// Profile connection lifecycle transition reported by `hub_watcher` / `registry`.
    #[serde(rename_all = "camelCase")]
    ConnectionStatusChanged {
        profile_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runtime_id: Option<String>,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },

    /// Live Hub event received over WebSocket or Noise transport.
    #[serde(rename_all = "camelCase")]
    HubEvent {
        profile_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runtime_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seq: Option<u64>,
        event_type: String,
        payload: Value,
    },

    /// User-facing native notification request (replaces `tauri-plugin-notification`).
    #[serde(rename_all = "camelCase")]
    Notification {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runtime_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        title: String,
        body: String,
    },

    /// Incoming `mangosteen://` deep-link navigation intent and optional resolution.
    #[serde(rename_all = "camelCase")]
    DeepLinkNavigation {
        raw_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<DeepLinkTarget>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resolution: Option<DeepLinkResolution>,
    },

    /// 60Hz coalesced stream state batch applied; UI should re-read dirty runs/tasks.
    #[serde(rename_all = "camelCase")]
    StreamBatchFlushed {
        dirty_runs: Vec<String>,
        dirty_tasks: Vec<String>,
        events_ingested: usize,
        flushed_at_ms: i64,
    },

    /// Desktop window fullscreen state changed.
    #[serde(rename_all = "camelCase")]
    FullscreenChanged { fullscreen: bool },
}

/// Sink trait replacing `tauri::AppHandle::emit(...)` across all client background tasks.
pub trait ClientEventSink: Send + Sync {
    fn emit(&self, event: ClientEvent);

    fn emit_provision_log(&self, line: &str, stream: &str) {
        self.emit_provision_log_for(None, line, stream);
    }

    fn emit_provision_log_for(&self, profile_id: Option<&str>, line: &str, stream: &str) {
        self.emit(ClientEvent::ProvisionLog(ProvisionLogEvent {
            profile_id: profile_id.map(ToString::to_string),
            line: line.to_string(),
            stream: stream.to_string(),
        }));
    }

    fn emit_oob_state(&self, state: &str, message: Option<String>) {
        self.emit(ClientEvent::OobStateChanged(OobStateSnapshot {
            state: state.to_string(),
            message,
        }));
    }

    fn emit_workspace_changed(&self, profile_id: Option<String>, reason: Option<String>) {
        self.emit(ClientEvent::WorkspaceChanged { profile_id, reason });
    }

    fn emit_badge_count(&self, attention_count: usize, running_count: usize) {
        self.emit(ClientEvent::BadgeCountChanged {
            attention_count,
            running_count,
        });
    }
}

pub type SharedEventSink = Arc<dyn ClientEventSink>;

/// `tokio::sync::broadcast`-backed multi-subscriber event sink.
#[derive(Debug, Clone)]
pub struct BroadcastEventSink {
    tx: broadcast::Sender<ClientEvent>,
}

impl BroadcastEventSink {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        let (tx, _rx) = broadcast::channel(cap);
        Self { tx }
    }

    pub fn with_default_capacity() -> Self {
        Self::new(DEFAULT_EVENT_BUS_CAPACITY)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ClientEvent> {
        self.tx.subscribe()
    }

    pub fn sender(&self) -> broadcast::Sender<ClientEvent> {
        self.tx.clone()
    }

    pub fn receiver_count(&self) -> usize {
        self.tx.receiver_count()
    }

    pub fn into_shared(self) -> SharedEventSink {
        Arc::new(self)
    }
}

impl Default for BroadcastEventSink {
    fn default() -> Self {
        Self::with_default_capacity()
    }
}

impl ClientEventSink for BroadcastEventSink {
    fn emit(&self, event: ClientEvent) {
        let _ = self.tx.send(event);
    }
}

/// No-op event sink for headless usage or tests that do not observe events.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoopEventSink;

impl NoopEventSink {
    pub fn shared() -> SharedEventSink {
        Arc::new(Self)
    }
}

impl ClientEventSink for NoopEventSink {
    fn emit(&self, _event: ClientEvent) {}
}

/// Closure-backed event sink for GPUI observers or UniFFI (`mgs-ffi`) callbacks.
pub struct CallbackEventSink<F> {
    callback: F,
}

impl<F> CallbackEventSink<F>
where
    F: Fn(ClientEvent) + Send + Sync + 'static,
{
    pub fn new(callback: F) -> Self {
        Self { callback }
    }

    pub fn shared(callback: F) -> SharedEventSink {
        Arc::new(Self::new(callback))
    }
}

impl<F> ClientEventSink for CallbackEventSink<F>
where
    F: Fn(ClientEvent) + Send + Sync,
{
    fn emit(&self, event: ClientEvent) {
        (self.callback)(event);
    }
}
