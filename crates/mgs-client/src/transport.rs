//! Unified cross-platform `HubTransport` abstraction and concrete transports:
//! - [`LocalInProcessTransport`]: zero-hop in-process `mgs-server` / `mgs-hub` / `RuntimeEventBus`
//! - [`RemoteHttpWsTransport`]: remote / WSL / SSH-tunneled HTTP + WebSocket (`scope=local`)
//! - [`NoiseMobileTransport`] & [`NoisePairingClient`]: Noise_XX pairing + Noise_IK 1-RTT E2EE
//!   over direct LAN `/ws/mobile` or `mgs-relay` (`0x10`/`0x11`/`0x20`/`0x7F` wire framing,
//!   chunked RPC, heartbeat, `stream_resume`, and reconnect) for `apps/ios` via `mgs-ffi`.

use std::any::Any;
use std::collections::HashMap;
use std::future::Future;
#[cfg(feature = "local-hub")]
use std::path::{Path, PathBuf};
use std::pin::Pin;
#[cfg(feature = "local-hub")]
use std::sync::Mutex;
#[cfg(feature = "local-hub")]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
#[cfg(feature = "local-hub")]
use mgs_core::fs::canonical_root;
#[cfg(feature = "local-hub")]
use mgs_core::general_workspace::{
    ensure_general_workspace_initialized_sync_in_hub, is_general_workspace_path_in_hub,
};
#[cfg(feature = "local-hub")]
use mgs_core::runtime_lease::{
    RuntimeCapabilitiesOptions, build_runtime_capabilities, ensure_runtime_id,
    read_runtime_lock_record,
};
use mgs_crypto::mobile_auth::{
    MobileClientPolicy, ParsedPairingUri, compute_relay_mailbox_id, parse_pairing_uri,
};
use mgs_crypto::noise::{
    MANGOSTEEN_NOISE_PROLOGUE, NOISE_DHLEN, NoiseHandshake, NoiseHandshakeOptions, NoisePattern,
    NoiseRole, NoiseTransport, X25519KeyPair, from_base64_url,
};
#[cfg(feature = "local-hub")]
use mgs_hub::executor::types::HubPreferences;
#[cfg(feature = "local-hub")]
use mgs_hub::executor::{HubExecutor, HubExecutorOptions};
#[cfg(feature = "local-hub")]
use mgs_hub::preview::{PreviewManager, PreviewManagerOptions};
#[cfg(feature = "local-hub")]
use mgs_hub::project_watchers::{ProjectWatchersController, create_project_watchers};
#[cfg(feature = "local-hub")]
use mgs_hub::registry::{
    RegisterHubProjectOptions, find_hub_project_id_by_root_in_hub,
    is_auto_registrable_project_root, read_hub_config_in_hub, register_hub_project_in_hub,
    resolve_hub_dir,
};
#[cfg(feature = "local-hub")]
use mgs_hub::terminal::TerminalManager;
use mgs_protocol::mobile::{
    MOBILE_WIRE_CONTROL_ERR, MOBILE_WIRE_PAIR_HS, MOBILE_WIRE_SESSION_HS, MOBILE_WIRE_TRANSPORT,
    MobileControlError, MobileRpcResponse, RoutePreference,
};
#[cfg(feature = "local-hub")]
use mgs_server::event_bus::{
    RuntimeEventBus, RuntimeEventBusOptions, RuntimeEventScope, RuntimeEventSource,
    create_ui_scope_filter,
};
#[cfg(feature = "local-hub")]
use mgs_server::hub_api::{HubApiDeps, HubApiHandler, RuntimeRole};
#[cfg(feature = "local-hub")]
use mgs_server::project_api::{ProjectApiContext, ProjectApiDeps, ProjectApiRequestContext};
#[cfg(feature = "local-hub")]
use reqwest::header::HeaderMap;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderValue, ORIGIN};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::{Mutex as AsyncMutex, broadcast, mpsc, oneshot};
use tokio::task::AbortHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use url::Url;
use uuid::Uuid;

use crate::profiles::is_loopback_hub_url;

/// Boxed `Send` future alias used by the dyn-safe [`HubTransport`] trait.
pub type TransportFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("尚未连接到目标设备")]
    NotConnected,
    #[error("服务端拒绝连接 ({code}): {message}")]
    ServerRejected { code: String, message: String },
    #[error("请求失败 ({status}): {message}")]
    RemoteError {
        status: u16,
        code: Option<String>,
        message: String,
    },
    #[error("设备公钥与二维码不匹配，已中止连接以防中间人攻击")]
    PubkeyMismatch,
    #[error("没有可用的局域网或中继连接路径")]
    NoAvailableRoute,
    #[error("需要认证: {0}")]
    AuthRequired(String),
    #[error("无效请求参数: {0}")]
    InvalidInput(String),
    #[error("网络通信失败: {0}")]
    Network(String),
    #[error("Noise 加密/握手失败: {0}")]
    Crypto(String),
    #[error("JSON 序列化/解析失败: {0}")]
    Serialization(String),
    #[error("请求已取消")]
    Cancelled,
    #[error("内部传输错误: {0}")]
    Internal(String),
}

impl TransportError {
    pub fn server_code(&self) -> Option<&str> {
        match self {
            Self::ServerRejected { code, .. } => Some(code.as_str()),
            Self::RemoteError { code, .. } => code.as_deref(),
            _ => None,
        }
    }
}

pub type TransportResult<T> = Result<T, TransportError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MobileRouteKind {
    LanDirect,
    BlindRelay,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum MobileConnectionState {
    #[serde(rename_all = "camelCase")]
    Offline {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Connecting,
    #[serde(rename_all = "camelCase")]
    Online {
        route: MobileRouteKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rtt_ms: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Revoked {
        reason: String,
    },
}

impl MobileConnectionState {
    pub fn is_online(&self) -> bool {
        matches!(self, Self::Online { .. })
    }

    pub fn is_revoked(&self) -> bool {
        matches!(self, Self::Revoked { .. })
    }
}

/// Live event emitted by any [`HubTransport::subscribe_events`] subscription.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TransportEvent {
    #[serde(rename_all = "camelCase")]
    HubEvent {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seq: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instance_nonce: Option<String>,
        event_type: String,
        payload: Value,
    },
    #[serde(rename_all = "camelCase")]
    CaughtUp {
        instance_nonce: String,
        current_seq: u64,
    },
    #[serde(rename_all = "camelCase")]
    ResyncRequired {
        reason: String,
        instance_nonce: String,
        current_seq: u64,
    },
    #[serde(rename_all = "camelCase")]
    AuthRevoked { reason: String },
    #[serde(rename_all = "camelCase")]
    Connected {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        route: Option<MobileRouteKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rtt_ms: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Disconnected {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

struct AbortOnDrop(AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Active event stream subscription returned by [`HubTransport::subscribe_events`].
/// Dropping this handle automatically unsubscribes from the underlying event bus or closes
/// the background reader task.
pub struct TransportSubscription {
    rx: mpsc::UnboundedReceiver<TransportEvent>,
    _guard: Option<Box<dyn Any + Send + Sync>>,
}

impl TransportSubscription {
    fn new(
        rx: mpsc::UnboundedReceiver<TransportEvent>,
        guard: Option<Box<dyn Any + Send + Sync>>,
    ) -> Self {
        Self { rx, _guard: guard }
    }

    pub async fn recv(&mut self) -> Option<TransportEvent> {
        self.rx.recv().await
    }

    pub fn try_recv(&mut self) -> Result<TransportEvent, mpsc::error::TryRecvError> {
        self.rx.try_recv()
    }
}

/// Unified async transport interface shared by GPUI desktop (`LocalInProcessTransport`,
/// `RemoteHttpWsTransport`) and iOS via `mgs-ffi` (`NoiseMobileTransport`).
pub trait HubTransport: Send + Sync {
    fn fetch_hub_state(&self) -> TransportFuture<'_, TransportResult<Value>>;

    fn fetch_attention(&self) -> TransportFuture<'_, TransportResult<Value>>;

    fn list_tasks<'a>(&'a self, project_id: &'a str)
    -> TransportFuture<'a, TransportResult<Value>>;

    fn get_task_detail<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn create_task<'a>(
        &'a self,
        project_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn send_turn<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn cancel_run<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn resolve_elicitation<'a>(
        &'a self,
        run_id: &'a str,
        elicitation_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn get_task_diff<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn run_checks<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn deliver_task<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        action: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn http_json_request<'a>(
        &'a self,
        method: &'a str,
        path: &'a str,
        body: Option<Value>,
    ) -> TransportFuture<'a, TransportResult<Value>>;

    fn subscribe_events(&self) -> TransportFuture<'_, TransportResult<TransportSubscription>>;
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn encode_query_component(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

fn encode_path_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn project_api_path(base_path: &str, project_id: &str) -> String {
    let sep = if base_path.contains('?') { '&' } else { '?' };
    format!(
        "{base_path}{sep}project={}",
        encode_query_component(project_id)
    )
}

fn extract_remote_error(status: u16, body: &Value) -> TransportError {
    let err_obj = body.get("error").and_then(Value::as_object);
    let code = err_obj
        .and_then(|o| o.get("code"))
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let message = err_obj
        .and_then(|o| o.get("message"))
        .and_then(Value::as_str)
        .or_else(|| body.get("message").and_then(Value::as_str))
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("HTTP {status}"));
    if status == 401 {
        return TransportError::AuthRequired(message);
    }
    TransportError::RemoteError {
        status,
        code,
        message,
    }
}

fn parse_hub_event_from_value(val: Value) -> TransportEvent {
    let event_type = val
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let seq = val.get("seq").and_then(Value::as_u64);
    let instance_nonce = val
        .get("instanceNonce")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    TransportEvent::HubEvent {
        seq,
        instance_nonce,
        event_type,
        payload: val,
    }
}

fn normalize_deliver_action(action: &str) -> TransportResult<&str> {
    let clean = action.trim().trim_start_matches('/');
    let clean = clean.strip_prefix("deliver/").unwrap_or(clean);
    match clean {
        "pr" | "merge" | "commit" | "push" | "sync-pr" | "suggest" => Ok(clean),
        other => Err(TransportError::InvalidInput(format!(
            "不支持的交付动作: {other}"
        ))),
    }
}

// =============================================================================
// 1. LocalInProcessTransport (Zero-hop in-process HubApiHandler + RuntimeEventBus)
// =============================================================================

#[cfg(feature = "local-hub")]
mod local_in_process {
    use mgs_server::mobile::{MobileSubsystem, MobileSubsystemDeps};

    use super::*;

    #[derive(Clone)]
    pub struct LocalInProcessConfig {
        pub root: PathBuf,
        pub hub_dir: Option<PathBuf>,
        pub hub_mode: bool,
        pub runtime_id: Option<String>,
        pub instance_nonce: Option<String>,
        pub executor: Option<HubExecutor>,
    }

    impl LocalInProcessConfig {
        pub fn new(root: impl Into<PathBuf>) -> Self {
            Self {
                root: root.into(),
                hub_dir: None,
                hub_mode: true,
                runtime_id: None,
                instance_nonce: None,
                executor: None,
            }
        }
    }

    struct LocalInProcessInner {
        hub_api: HubApiHandler,
        mobile: Option<MobileSubsystem>,
        event_bus: RuntimeEventBus,
        executor: HubExecutor,
        preview_manager: Option<Arc<PreviewManager>>,
        terminal_manager: Option<Arc<TerminalManager>>,
        watchers: Option<Arc<ProjectWatchersController>>,
        unsub_executor: Mutex<Option<Box<dyn FnOnce() + Send>>>,
        stopped: AtomicBool,
    }

    impl Drop for LocalInProcessInner {
        fn drop(&mut self) {
            self.shutdown_sync();
        }
    }

    impl LocalInProcessInner {
        fn shutdown_sync(&self) {
            if self.stopped.swap(true, Ordering::SeqCst) {
                return;
            }
            if let Some(unsub) = self
                .unsub_executor
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                unsub();
            }
            if let Some(m) = &self.mobile {
                m.stop();
            }
            if let Some(pm) = &self.preview_manager {
                pm.stop_all();
            }
            if let Some(tm) = &self.terminal_manager {
                tm.close_all();
            }
            if let Some(w) = &self.watchers {
                w.close_all();
            }
            self.event_bus.dispose();
        }
    }

    /// Zero-hop local transport calling `mgs-server`'s [`HubApiHandler`], [`HubExecutor`],
    /// and [`RuntimeEventBus`] directly in-process — no loopback TCP socket, no `bridge.rs`.
    #[derive(Clone)]
    pub struct LocalInProcessTransport {
        inner: Arc<LocalInProcessInner>,
    }

    impl LocalInProcessTransport {
        /// Builds a self-contained in-process Mangosteen Hub stack with zero network listener.
        pub fn new(config: LocalInProcessConfig) -> TransportResult<Self> {
            let default_root = canonical_root(&config.root)
                .map_err(|e| TransportError::Internal(format!("解析项目根目录失败: {e}")))?;
            let hub_mode = config.hub_mode;
            let hub_dir = config.hub_dir.unwrap_or_else(resolve_hub_dir);
            let runtime_id = match config.runtime_id {
                Some(id) => id,
                None => ensure_runtime_id(Some(&hub_dir))
                    .map_err(|e| TransportError::Internal(format!("初始化 runtimeId 失败: {e}")))?,
            };
            let instance_nonce = match config.instance_nonce {
                Some(n) => n,
                None => read_runtime_lock_record(Some(&hub_dir))
                    .ok()
                    .flatten()
                    .map(|r| r.instance_nonce)
                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
            };
            let capabilities = build_runtime_capabilities(Some(&RuntimeCapabilitiesOptions {
                scope_local: true,
                attached_runtime: Some(true),
                automations: false,
            }));

            let hub_dir_prefs = hub_dir.clone();
            let executor = config.executor.unwrap_or_else(|| {
                HubExecutor::new(HubExecutorOptions {
                    get_hub_preferences: Some(Arc::new(move || {
                        let cfg = read_hub_config_in_hub(&hub_dir_prefs);
                        HubPreferences {
                            output_language: cfg.output_language,
                            model_visibility: cfg.model_visibility,
                            observability: cfg.observability,
                        }
                    })),
                    ..Default::default()
                })
            });

            if hub_mode && is_auto_registrable_project_root(&default_root).unwrap_or(false) {
                let _ = register_hub_project_in_hub(
                    &hub_dir,
                    &default_root,
                    RegisterHubProjectOptions {
                        name: None,
                        activate: Some(true),
                    },
                );
            }
            if hub_mode {
                let _ = ensure_general_workspace_initialized_sync_in_hub(&hub_dir);
            }

            let hub_dir_bus_pid = hub_dir.clone();
            let hub_dir_bus_gen = hub_dir.clone();
            let event_bus = RuntimeEventBus::new(RuntimeEventBusOptions {
                resolve_project_id_by_root: Some(Arc::new(move |root| {
                    if hub_mode {
                        find_hub_project_id_by_root_in_hub(&hub_dir_bus_pid, root)
                    } else {
                        None
                    }
                })),
                is_general_workspace_root: Some(Arc::new(move |root| {
                    hub_mode && is_general_workspace_path_in_hub(&hub_dir_bus_gen, Path::new(root))
                })),
                ..Default::default()
            });

            let bus_for_broadcast = event_bus.clone();
            let broadcast_ui: Arc<dyn Fn(Value) + Send + Sync> = Arc::new(move |ev| {
                bus_for_broadcast.publish(ev, RuntimeEventSource::Local);
            });

            let bus_for_watchers = event_bus.clone();
            let watchers = Arc::new(create_project_watchers(
                Arc::new(move |ev| {
                    if let Ok(val) = serde_json::to_value(&ev) {
                        bus_for_watchers.publish(val, RuntimeEventSource::Local);
                    }
                }),
                None,
            ));
            let watchers_ensure = Arc::clone(&watchers);
            let ensure_watcher_for: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |root| {
                watchers_ensure.ensure_watcher_for(&root.to_string_lossy());
            });
            let watchers_close = Arc::clone(&watchers);
            let close_watcher_for: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |root| {
                watchers_close.close_watcher_for(&root.to_string_lossy());
            });

            let bus_for_preview = event_bus.clone();
            let preview_manager = Arc::new(PreviewManager::new(PreviewManagerOptions {
                on_change: Some(Arc::new(move |info| {
                    bus_for_preview.publish(
                        json!({
                            "type": "task.updated",
                            "reason": "preview.updated",
                            "root": info.project_root,
                            "taskId": info.task_id,
                            "previewState": info.state,
                            "previewPort": info.port,
                            "at": now_ms(),
                        }),
                        RuntimeEventSource::Local,
                    );
                })),
                ..Default::default()
            }));
            let terminal_manager = Arc::new(TerminalManager::new());

            let project_api_ctx = ProjectApiContext::new(ProjectApiDeps {
                hub_dir: hub_dir.clone(),
                executor: executor.clone(),
                preview_manager: Arc::clone(&preview_manager),
                terminal_manager: Some(Arc::clone(&terminal_manager)),
                broadcast_ui: Arc::clone(&broadcast_ui),
                ensure_watcher_for: Some(Arc::clone(&ensure_watcher_for)),
                github_deps: None,
            });

            let pm_stop = Arc::clone(&preview_manager);
            let tm_stop = Arc::clone(&terminal_manager);
            let hub_api = HubApiHandler::new(HubApiDeps {
                default_root: default_root.clone(),
                hub_dir: hub_dir.clone(),
                hub_mode,
                runtime_role: RuntimeRole::Hub,
                attached_mode: true,
                runtime_id: Some(runtime_id),
                instance_nonce: Some(instance_nonce),
                capabilities: Some(capabilities),
                automations: None,
                feishu: None,
                node_tunnel: None,
                remote_preview_proxy: None,
                get_node_export_status: None,
                reload_node_export: None,
                get_bind_target: None,
                shutdown_self: None,
                executor: executor.clone(),
                project_api_ctx,
                broadcast_ui,
                ensure_watcher_for,
                close_watcher_for: Some(close_watcher_for),
                stop_project_previews: Some(Arc::new(move |root| {
                    pm_stop.stop_project_previews(root);
                    let _ = tm_stop.close_by_project(root);
                })),
                on_disable_remote_terminal: None,
            })
            .map_err(|e| TransportError::Internal(format!("初始化本地 HubApiHandler 失败: {e}")))?;

            let bus_exec = event_bus.clone();
            let unsub_executor = executor.subscribe(Arc::new(move |ev| {
                let mut enriched = ev;
                if enriched.get("type").and_then(Value::as_str) == Some("elicitation.pending")
                    && enriched.get("root").is_none()
                    && let Some(root_val) = enriched
                        .get("item")
                        .and_then(Value::as_object)
                        .and_then(|o| o.get("root"))
                        .cloned()
                    && let Some(obj) = enriched.as_object_mut()
                {
                    obj.insert("root".into(), root_val);
                }
                bus_exec.publish(enriched, RuntimeEventSource::Local);
            }));

            let mobile = MobileSubsystem::new(MobileSubsystemDeps {
                runtime_id: hub_api.runtime_id().to_string(),
                instance_nonce: hub_api.instance_nonce().to_string(),
                hub_dir: hub_dir.clone(),
                hub_mode,
                default_root: default_root.clone(),
                executor: executor.clone(),
                event_bus: event_bus.clone(),
                hub_api: hub_api.clone(),
                get_lan_address_hint: Arc::new(|| None),
                broadcast_ui: Arc::new({
                    let bus = event_bus.clone();
                    move |ev| bus.publish(ev, RuntimeEventSource::Local)
                }),
                bark_fetch_impl: None,
            })
            .ok();

            Ok(Self {
                inner: Arc::new(LocalInProcessInner {
                    hub_api,
                    mobile,
                    event_bus,
                    executor,
                    preview_manager: Some(preview_manager),
                    terminal_manager: Some(terminal_manager),
                    watchers: Some(watchers),
                    unsub_executor: Mutex::new(Some(unsub_executor)),
                    stopped: AtomicBool::new(false),
                }),
            })
        }

        /// Wraps an already-constructed in-process [`HubApiHandler`], [`RuntimeEventBus`],
        /// and [`HubExecutor`] directly with zero HTTP hop.
        pub fn from_parts(
            hub_api: HubApiHandler,
            event_bus: RuntimeEventBus,
            executor: HubExecutor,
        ) -> Self {
            Self::from_parts_with_mobile(hub_api, event_bus, executor, None)
        }

        /// Wraps an already-constructed in-process [`HubApiHandler`], [`RuntimeEventBus`],
        /// [`HubExecutor`], and optional [`MobileSubsystem`] directly with zero HTTP hop.
        pub fn from_parts_with_mobile(
            hub_api: HubApiHandler,
            event_bus: RuntimeEventBus,
            executor: HubExecutor,
            mobile: Option<MobileSubsystem>,
        ) -> Self {
            Self {
                inner: Arc::new(LocalInProcessInner {
                    hub_api,
                    mobile,
                    event_bus,
                    executor,
                    preview_manager: None,
                    terminal_manager: None,
                    watchers: None,
                    unsub_executor: Mutex::new(None),
                    stopped: AtomicBool::new(false),
                }),
            }
        }

        pub fn runtime_id(&self) -> &str {
            self.inner.hub_api.runtime_id()
        }

        pub fn instance_nonce(&self) -> &str {
            self.inner.hub_api.instance_nonce()
        }

        pub fn executor(&self) -> &HubExecutor {
            &self.inner.executor
        }

        pub fn event_bus(&self) -> &RuntimeEventBus {
            &self.inner.event_bus
        }

        pub fn hub_api(&self) -> &HubApiHandler {
            &self.inner.hub_api
        }

        pub fn shutdown(&self) {
            self.inner.shutdown_sync();
        }

        pub async fn shutdown_async(&self) {
            self.inner.shutdown_sync();
            self.inner.executor.shutdown_all().await;
        }

        async fn dispatch_in_process(
            &self,
            method_str: &str,
            path: &str,
            body: Option<Value>,
        ) -> TransportResult<Value> {
            let method =
                reqwest::Method::from_bytes(method_str.trim().to_ascii_uppercase().as_bytes())
                    .map_err(|_| {
                        TransportError::InvalidInput(format!("无效 HTTP 方法: {method_str}"))
                    })?;
            let normalized_path = if path.starts_with('/') {
                path.to_string()
            } else {
                format!("/{path}")
            };
            let url = Url::parse(&format!("http://127.0.0.1{normalized_path}"))
                .map_err(|e| TransportError::InvalidInput(format!("无效本地 API 路径: {e}")))?;

            let mut headers = HeaderMap::new();
            let raw_body = if let Some(b) = body {
                headers.insert(
                    CONTENT_TYPE,
                    HeaderValue::from_static("application/json; charset=utf-8"),
                );
                serde_json::to_vec(&b).map_err(|e| TransportError::Serialization(e.to_string()))?
            } else {
                Vec::new()
            };

            let response = if let Some(mobile) = &self.inner.mobile
                && let Some(resp) = mobile
                    .handle_admin_api(&method, &url, &raw_body, true)
                    .await
                    .map_err(|err| TransportError::RemoteError {
                        status: err.http_status(),
                        code: Some(err.code.as_str().to_string()),
                        message: err.message,
                    })? {
                resp
            } else {
                self.inner
                    .hub_api
                    .handle(
                        &method,
                        &url,
                        &headers,
                        &raw_body,
                        ProjectApiRequestContext { is_local: true },
                    )
                    .await
                    .map_err(|err| TransportError::RemoteError {
                        status: err.http_status(),
                        code: Some(err.code.as_str().to_string()),
                        message: err.message,
                    })?
            };

            let status = response.status().as_u16();
            let mut bytes = Vec::new();
            let mut stream = response.into_body().into_data_stream();
            while let Some(chunk) = stream.next().await {
                let data =
                    chunk.map_err(|e| TransportError::Internal(format!("读取响应体失败: {e}")))?;
                bytes.extend_from_slice(&data);
            }

            let parsed = if bytes.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice::<Value>(&bytes)
                    .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
            };

            if !(200..300).contains(&status) {
                return Err(extract_remote_error(status, &parsed));
            }
            Ok(parsed)
        }
    }

    impl HubTransport for LocalInProcessTransport {
        fn fetch_hub_state(&self) -> TransportFuture<'_, TransportResult<Value>> {
            Box::pin(self.dispatch_in_process("GET", "/api/hub/state?scope=local", None))
        }

        fn fetch_attention(&self) -> TransportFuture<'_, TransportResult<Value>> {
            Box::pin(self.dispatch_in_process("GET", "/api/hub/attention?scope=local", None))
        }

        fn list_tasks<'a>(
            &'a self,
            project_id: &'a str,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            let path = project_api_path("/api/tasks", project_id);
            Box::pin(async move { self.dispatch_in_process("GET", &path, None).await })
        }

        fn get_task_detail<'a>(
            &'a self,
            project_id: &'a str,
            task_id: &'a str,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            let path = project_api_path(&format!("/api/tasks/{task_id}"), project_id);
            Box::pin(async move { self.dispatch_in_process("GET", &path, None).await })
        }

        fn create_task<'a>(
            &'a self,
            project_id: &'a str,
            body: Value,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            let path = project_api_path("/api/tasks", project_id);
            Box::pin(async move { self.dispatch_in_process("POST", &path, Some(body)).await })
        }

        fn send_turn<'a>(
            &'a self,
            project_id: &'a str,
            task_id: &'a str,
            body: Value,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            let path = project_api_path(&format!("/api/tasks/{task_id}/turns"), project_id);
            Box::pin(async move { self.dispatch_in_process("POST", &path, Some(body)).await })
        }

        fn cancel_run<'a>(
            &'a self,
            project_id: &'a str,
            task_id: &'a str,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            let path = project_api_path(&format!("/api/tasks/{task_id}/stop"), project_id);
            Box::pin(async move {
                self.dispatch_in_process("POST", &path, Some(json!({})))
                    .await
            })
        }

        fn resolve_elicitation<'a>(
            &'a self,
            run_id: &'a str,
            elicitation_id: &'a str,
            body: Value,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            let path = format!("/api/runs/{run_id}/elicitations/{elicitation_id}");
            Box::pin(async move { self.dispatch_in_process("POST", &path, Some(body)).await })
        }

        fn get_task_diff<'a>(
            &'a self,
            project_id: &'a str,
            task_id: &'a str,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            let path = project_api_path(&format!("/api/tasks/{task_id}/diff"), project_id);
            Box::pin(async move { self.dispatch_in_process("GET", &path, None).await })
        }

        fn run_checks<'a>(
            &'a self,
            project_id: &'a str,
            task_id: &'a str,
            body: Value,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            let path = project_api_path(&format!("/api/tasks/{task_id}/checks"), project_id);
            Box::pin(async move { self.dispatch_in_process("POST", &path, Some(body)).await })
        }

        fn deliver_task<'a>(
            &'a self,
            project_id: &'a str,
            task_id: &'a str,
            action: &'a str,
            body: Value,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            Box::pin(async move {
                let clean_action = normalize_deliver_action(action)?;
                let path = project_api_path(
                    &format!("/api/tasks/{task_id}/deliver/{clean_action}"),
                    project_id,
                );
                self.dispatch_in_process("POST", &path, Some(body)).await
            })
        }

        fn http_json_request<'a>(
            &'a self,
            method: &'a str,
            path: &'a str,
            body: Option<Value>,
        ) -> TransportFuture<'a, TransportResult<Value>> {
            Box::pin(self.dispatch_in_process(method, path, body))
        }

        fn subscribe_events(&self) -> TransportFuture<'_, TransportResult<TransportSubscription>> {
            Box::pin(async move {
                let (tx, rx) = mpsc::unbounded_channel();
                let _ = tx.send(TransportEvent::Connected {
                    route: None,
                    rtt_ms: Some(0),
                });
                let sub = self.inner.event_bus.subscribe(
                    Some(create_ui_scope_filter(RuntimeEventScope::Local)),
                    Arc::new(move |ev, _src| {
                        let _ = tx.send(parse_hub_event_from_value(ev.clone()));
                    }),
                );
                Ok(TransportSubscription::new(rx, Some(Box::new(sub))))
            })
        }
    }
} // mod local_in_process

#[cfg(feature = "local-hub")]
pub use local_in_process::{LocalInProcessConfig, LocalInProcessTransport};

// =============================================================================
// 2. RemoteHttpWsTransport (reqwest + tokio-tungstenite with scope=local)
// =============================================================================

fn compute_origin(base_url: &str) -> Option<String> {
    let parsed = Url::parse(base_url).ok()?;
    let host = parsed.host_str()?;
    let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{}://{}{}", parsed.scheme(), host, port))
}

fn build_remote_local_ws_url(base_url: &str) -> TransportResult<String> {
    let mut parsed = Url::parse(base_url)
        .map_err(|e| TransportError::InvalidInput(format!("无效 Hub 地址: {e}")))?;
    let scheme = match parsed.scheme() {
        "https" => "wss",
        "http" => "ws",
        "ws" | "wss" => parsed.scheme(),
        other => {
            return Err(TransportError::InvalidInput(format!(
                "不支持的 Hub 协议: {other}"
            )));
        }
    };
    let scheme_owned = scheme.to_string();
    parsed
        .set_scheme(&scheme_owned)
        .map_err(|_| TransportError::InvalidInput("转换 WebSocket 协议失败".to_string()))?;
    Ok(format!(
        "{}/ws?scope=local",
        parsed.as_str().trim_end_matches('/')
    ))
}

fn enforce_scope_local_on_hub_path(path: &str) -> String {
    let normalized = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    let Ok(mut parsed) = Url::parse(&format!("http://127.0.0.1{normalized}")) else {
        return normalized;
    };
    if matches!(parsed.path(), "/api/hub/state" | "/api/hub/attention") {
        let has_scope = parsed.query_pairs().any(|(k, _)| k == "scope");
        if !has_scope {
            parsed.query_pairs_mut().append_pair("scope", "local");
        }
        return match parsed.query() {
            Some(q) if !q.is_empty() => format!("{}?{q}", parsed.path()),
            _ => parsed.path().to_string(),
        };
    }
    normalized
}

/// HTTP + WebSocket transport targeting any remote, WSL, or SSH-tunneled Mangosteen Hub.
/// Enforces `scope=local` on `/api/hub/state`, `/api/hub/attention`, and `/ws`, with
/// `Authorization: Bearer` and `Origin` header support.
#[derive(Clone)]
pub struct RemoteHttpWsTransport {
    base_url: String,
    bearer_token: Arc<RwLock<Option<String>>>,
    client: reqwest::Client,
    request_timeout: Duration,
}

impl RemoteHttpWsTransport {
    pub fn new(base_url: impl Into<String>, bearer_token: Option<String>) -> TransportResult<Self> {
        Self::with_timeout(base_url, bearer_token, Duration::from_secs(30))
    }

    pub fn with_timeout(
        base_url: impl Into<String>,
        bearer_token: Option<String>,
        request_timeout: Duration,
    ) -> TransportResult<Self> {
        let clean = base_url.into().trim().trim_end_matches('/').to_string();
        let parsed = Url::parse(&clean)
            .map_err(|e| TransportError::InvalidInput(format!("无效 Hub 地址: {e}")))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(TransportError::InvalidInput(
                "RemoteHttpWsTransport 仅支持 http:// 或 https:// 地址".to_string(),
            ));
        }
        let mut builder = reqwest::Client::builder().timeout(request_timeout);
        if is_loopback_hub_url(&clean) {
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|e| TransportError::Internal(format!("初始化 HTTP 客户端失败: {e}")))?;
        Ok(Self {
            base_url: clean,
            bearer_token: Arc::new(RwLock::new(bearer_token.filter(|s| !s.trim().is_empty()))),
            client,
            request_timeout,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn set_bearer_token(&self, token: Option<String>) {
        if let Ok(mut guard) = self.bearer_token.write() {
            *guard = token.filter(|s| !s.trim().is_empty());
        }
    }

    pub fn bearer_token(&self) -> Option<String> {
        self.bearer_token.read().ok().and_then(|g| g.clone())
    }

    async fn send_json_request(
        &self,
        method_str: &str,
        path: &str,
        body: Option<Value>,
    ) -> TransportResult<Value> {
        let method = reqwest::Method::from_bytes(method_str.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| TransportError::InvalidInput(format!("无效 HTTP 方法: {method_str}")))?;
        let scoped_path = enforce_scope_local_on_hub_path(path);
        let url = format!("{}{}", self.base_url, scoped_path);

        let mut req = self
            .client
            .request(method, &url)
            .timeout(self.request_timeout);
        if let Some(origin) = compute_origin(&self.base_url) {
            req = req.header(ORIGIN, origin);
        }
        if let Some(tok) = self.bearer_token() {
            req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
        }
        if let Some(b) = body {
            req = req.json(&b);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| TransportError::Network(e.to_string()))?;
        let status = resp.status().as_u16();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| TransportError::Network(e.to_string()))?;

        let parsed = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice::<Value>(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };

        if !(200..300).contains(&status) {
            return Err(extract_remote_error(status, &parsed));
        }
        Ok(parsed)
    }

    /// Uploads files via RFC 2046 `multipart/form-data` (used by `POST /api/uploads`).
    pub async fn upload_multipart(
        &self,
        path: &str,
        files: &[(String, Option<String>, Vec<u8>)],
    ) -> TransportResult<Value> {
        let boundary = format!("mgs-upload-{}", uuid::Uuid::new_v4().simple());
        let mut body = Vec::new();
        for (name, mime, bytes) in files {
            let safe_name = name.replace(['"', '\r', '\n'], "_");
            let ct = mime.as_deref().unwrap_or("application/octet-stream");
            body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
            body.extend_from_slice(
                format!(
                    "Content-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\n"
                )
                .as_bytes(),
            );
            body.extend_from_slice(format!("Content-Type: {ct}\r\n\r\n").as_bytes());
            body.extend_from_slice(bytes);
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

        let scoped_path = enforce_scope_local_on_hub_path(path);
        let url = format!("{}{}", self.base_url, scoped_path);
        let mut req = self
            .client
            .post(&url)
            .timeout(self.request_timeout)
            .header(
                CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(body);
        if let Some(origin) = compute_origin(&self.base_url) {
            req = req.header(ORIGIN, origin);
        }
        if let Some(tok) = self.bearer_token() {
            req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
        }

        let resp = req
            .send()
            .await
            .map_err(|e| TransportError::Network(e.to_string()))?;
        let status = resp.status().as_u16();
        let resp_bytes = resp
            .bytes()
            .await
            .map_err(|e| TransportError::Network(e.to_string()))?;
        let parsed = if resp_bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice::<Value>(&resp_bytes).unwrap_or_else(|_| {
                Value::String(String::from_utf8_lossy(&resp_bytes).into_owned())
            })
        };
        if !(200..300).contains(&status) {
            return Err(extract_remote_error(status, &parsed));
        }
        Ok(parsed)
    }
}

impl HubTransport for RemoteHttpWsTransport {
    fn fetch_hub_state(&self) -> TransportFuture<'_, TransportResult<Value>> {
        Box::pin(self.send_json_request("GET", "/api/hub/state?scope=local", None))
    }

    fn fetch_attention(&self) -> TransportFuture<'_, TransportResult<Value>> {
        Box::pin(self.send_json_request("GET", "/api/hub/attention?scope=local", None))
    }

    fn list_tasks<'a>(
        &'a self,
        project_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = project_api_path("/api/tasks", project_id);
        Box::pin(async move { self.send_json_request("GET", &path, None).await })
    }

    fn get_task_detail<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = project_api_path(&format!("/api/tasks/{task_id}"), project_id);
        Box::pin(async move { self.send_json_request("GET", &path, None).await })
    }

    fn create_task<'a>(
        &'a self,
        project_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = project_api_path("/api/tasks", project_id);
        Box::pin(async move { self.send_json_request("POST", &path, Some(body)).await })
    }

    fn send_turn<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = project_api_path(&format!("/api/tasks/{task_id}/turns"), project_id);
        Box::pin(async move { self.send_json_request("POST", &path, Some(body)).await })
    }

    fn cancel_run<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = project_api_path(&format!("/api/tasks/{task_id}/stop"), project_id);
        Box::pin(async move { self.send_json_request("POST", &path, Some(json!({}))).await })
    }

    fn resolve_elicitation<'a>(
        &'a self,
        run_id: &'a str,
        elicitation_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!("/api/runs/{run_id}/elicitations/{elicitation_id}");
        Box::pin(async move { self.send_json_request("POST", &path, Some(body)).await })
    }

    fn get_task_diff<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = project_api_path(&format!("/api/tasks/{task_id}/diff"), project_id);
        Box::pin(async move { self.send_json_request("GET", &path, None).await })
    }

    fn run_checks<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = project_api_path(&format!("/api/tasks/{task_id}/checks"), project_id);
        Box::pin(async move { self.send_json_request("POST", &path, Some(body)).await })
    }

    fn deliver_task<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        action: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        Box::pin(async move {
            let clean_action = normalize_deliver_action(action)?;
            let path = project_api_path(
                &format!("/api/tasks/{task_id}/deliver/{clean_action}"),
                project_id,
            );
            self.send_json_request("POST", &path, Some(body)).await
        })
    }

    fn http_json_request<'a>(
        &'a self,
        method: &'a str,
        path: &'a str,
        body: Option<Value>,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        Box::pin(self.send_json_request(method, path, body))
    }

    fn subscribe_events(&self) -> TransportFuture<'_, TransportResult<TransportSubscription>> {
        Box::pin(async move {
            let ws_url = build_remote_local_ws_url(&self.base_url)?;
            let mut ws_req = ws_url
                .into_client_request()
                .map_err(|e| TransportError::InvalidInput(format!("构造 WS 请求失败: {e}")))?;
            if let Some(origin) = compute_origin(&self.base_url)
                && let Ok(hv) = HeaderValue::from_str(&origin)
            {
                ws_req.headers_mut().insert(ORIGIN, hv);
            }
            if let Some(tok) = self.bearer_token()
                && let Ok(hv) = HeaderValue::from_str(&format!("Bearer {tok}"))
            {
                ws_req.headers_mut().insert(AUTHORIZATION, hv);
            }

            let started = Instant::now();
            let (ws_stream, _) =
                tokio::time::timeout(Duration::from_secs(8), connect_async(ws_req))
                    .await
                    .map_err(|_| TransportError::Network("建立 WebSocket 连接超时".to_string()))?
                    .map_err(|e| {
                        TransportError::Network(format!("建立 WebSocket 连接失败: {e}"))
                    })?;
            let rtt_ms = started.elapsed().as_millis() as u64;

            let (tx, rx) = mpsc::unbounded_channel();
            let _ = tx.send(TransportEvent::Connected {
                route: None,
                rtt_ms: Some(rtt_ms),
            });

            let (_write, mut read) = ws_stream.split();
            let handle = tokio::spawn(async move {
                while let Some(item) = read.next().await {
                    match item {
                        Ok(Message::Text(text)) => {
                            if let Ok(val) = serde_json::from_str::<Value>(text.as_str())
                                && tx.send(parse_hub_event_from_value(val)).is_err()
                            {
                                break;
                            }
                        }
                        Ok(Message::Close(frame)) => {
                            let reason = frame.map(|f| f.reason.to_string());
                            let _ = tx.send(TransportEvent::Disconnected { reason });
                            break;
                        }
                        Err(err) => {
                            let _ = tx.send(TransportEvent::Disconnected {
                                reason: Some(err.to_string()),
                            });
                            break;
                        }
                        _ => {}
                    }
                }
            });

            Ok(TransportSubscription::new(
                rx,
                Some(Box::new(AbortOnDrop(handle.abort_handle()))),
            ))
        })
    }
}

// =============================================================================
// 3. NoiseMobileTransport & NoisePairingClient (Noise_XX / Noise_IK + LAN / Relay)
// =============================================================================

/// Keep individual encrypted JSON frames safely below Noise's 65,519-byte plaintext cap.
pub const MOBILE_MAX_SINGLE_PAYLOAD_BYTES: usize = 44 * 1024;
pub const MOBILE_CHUNK_BYTES: usize = 32 * 1024;

pub struct MobileTransportChunking;

impl MobileTransportChunking {
    pub fn split_outgoing_request(req_id: &str, json_data: &[u8]) -> TransportResult<Vec<Vec<u8>>> {
        if json_data.len() <= MOBILE_MAX_SINGLE_PAYLOAD_BYTES {
            return Ok(vec![json_data.to_vec()]);
        }
        let total = json_data.len().div_ceil(MOBILE_CHUNK_BYTES);
        let mut envelopes = Vec::with_capacity(total);
        for index in 0..total {
            let start = index * MOBILE_CHUNK_BYTES;
            let end = (start + MOBILE_CHUNK_BYTES).min(json_data.len());
            let slice = &json_data[start..end];
            let obj = json!({
                "type": "rpc_req_chunk",
                "reqId": req_id,
                "index": index,
                "total": total,
                "dataB64": BASE64_STANDARD.encode(slice),
            });
            let bytes = serde_json::to_vec(&obj)
                .map_err(|e| TransportError::Serialization(e.to_string()))?;
            envelopes.push(bytes);
        }
        Ok(envelopes)
    }
}

fn frame_wire(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + body.len());
    out.push(tag);
    out.extend_from_slice(body);
    out
}

fn normalize_lan_mobile_ws_url(lan: &str) -> Option<String> {
    let trimmed = lan.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.starts_with("ws://") || trimmed.starts_with("wss://") {
        trimmed.to_string()
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{}/ws/mobile", rest.trim_end_matches('/'))
    } else if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{}/ws/mobile", rest.trim_end_matches('/'))
    } else {
        format!("ws://{}/ws/mobile", trimmed.trim_end_matches('/'))
    };
    Url::parse(&candidate).ok().map(|u| u.to_string())
}

fn build_relay_client_ws_url(
    relay_url: &str,
    mailbox_id: &str,
    relay_token: Option<&str>,
) -> Option<String> {
    let trimmed = relay_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let replaced = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("HTTPS://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("HTTP://") {
        format!("ws://{rest}")
    } else {
        trimmed.to_string()
    };
    let mut url = Url::parse(&replaced).ok()?;
    if !url.path().ends_with("/client") {
        let trimmed_path = url.path().trim_end_matches('/');
        url.set_path(&format!("{trimmed_path}/client"));
    }
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("mailbox", mailbox_id);
        if let Some(tok) = relay_token.map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("token", tok);
        }
    }
    Some(url.to_string())
}

/// Configuration for connecting to a previously paired Mangosteen Runtime over LAN or Blind Relay.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedRuntimeEndpoint {
    pub runtime_id: String,
    pub runtime_public_key_b64: String,
    pub mailbox_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_token: Option<String>,
    #[serde(default)]
    pub route_preference: RoutePreference,
    #[serde(default = "default_mobile_app_version")]
    pub app_version: String,
    #[serde(default = "default_mobile_device_name")]
    pub device_name: String,
}

fn default_mobile_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

fn default_mobile_device_name() -> String {
    "Mangosteen Mobile".to_string()
}

impl PairedRuntimeEndpoint {
    pub fn new(
        runtime_id: impl Into<String>,
        runtime_public_key_b64: impl Into<String>,
        lan_address: Option<String>,
        relay_url: Option<String>,
        relay_token: Option<String>,
    ) -> Self {
        let runtime_id = runtime_id.into();
        let runtime_public_key_b64 = runtime_public_key_b64.into();
        let mailbox_id = compute_relay_mailbox_id(&runtime_id, &runtime_public_key_b64);
        Self {
            runtime_id,
            runtime_public_key_b64,
            mailbox_id,
            lan_address,
            relay_url,
            relay_token,
            route_preference: RoutePreference::Automatic,
            app_version: default_mobile_app_version(),
            device_name: default_mobile_device_name(),
        }
    }
}

pub struct MobileTransportRouting;

impl MobileTransportRouting {
    /// Builds ordered candidate WebSocket endpoints honoring `route_preference`, optional
    /// Bonjour-discovered LAN override, and last-working route preference.
    pub fn candidate_routes(
        endpoint: &PairedRuntimeEndpoint,
        discovered_lan_address: Option<&str>,
        preferred_route: Option<MobileRouteKind>,
    ) -> Vec<(MobileRouteKind, String)> {
        let lan_candidate = discovered_lan_address
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                endpoint
                    .lan_address
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        let lan_url = lan_candidate.and_then(normalize_lan_mobile_ws_url);

        let relay_url = if endpoint.route_preference == RoutePreference::Automatic {
            endpoint.relay_url.as_deref().and_then(|relay| {
                build_relay_client_ws_url(
                    relay,
                    &endpoint.mailbox_id,
                    endpoint.relay_token.as_deref(),
                )
            })
        } else {
            None
        };

        let mut routes = Vec::new();
        if preferred_route == Some(MobileRouteKind::BlindRelay) {
            if let Some(r) = relay_url {
                routes.push((MobileRouteKind::BlindRelay, r));
            }
            if let Some(l) = lan_url {
                routes.push((MobileRouteKind::LanDirect, l));
            }
        } else {
            if let Some(l) = lan_url {
                routes.push((MobileRouteKind::LanDirect, l));
            }
            if let Some(r) = relay_url {
                routes.push((MobileRouteKind::BlindRelay, r));
            }
        }
        routes
    }
}

/// Outcome returned when a host approves a single-use `Noise_XX` pairing request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingOutcome {
    pub client_id: String,
    pub runtime_id: String,
    pub host_name: String,
    pub policy: MobileClientPolicy,
    pub sas_code: String,
    pub route: MobileRouteKind,
}

/// Handles single-use `Noise_XX_25519_AESGCM_SHA256` QR pairing over direct LAN `/ws/mobile`
/// or `mgs-relay`, verifying the server's static public key against the QR code's `rpk`
/// and surfacing the 6-digit SAS verification code via callback.
pub struct NoisePairingClient {
    invite: ParsedPairingUri,
    client_keys: X25519KeyPair,
    client_name: String,
    relay_token: Option<String>,
}

impl NoisePairingClient {
    pub fn new(
        invite: ParsedPairingUri,
        client_keys: X25519KeyPair,
        client_name: impl Into<String>,
        relay_token: Option<String>,
    ) -> Self {
        Self {
            invite,
            client_keys,
            client_name: client_name.into(),
            relay_token,
        }
    }

    pub fn from_uri(
        raw_uri: &str,
        client_keys: X25519KeyPair,
        client_name: impl Into<String>,
        relay_token: Option<String>,
    ) -> TransportResult<Self> {
        let invite =
            parse_pairing_uri(raw_uri).map_err(|e| TransportError::InvalidInput(e.to_string()))?;
        Ok(Self::new(invite, client_keys, client_name, relay_token))
    }

    pub fn candidate_routes(&self) -> Vec<(MobileRouteKind, String)> {
        let mut routes = Vec::new();
        if let Some(ref lan) = self.invite.lan_address
            && let Some(url) = normalize_lan_mobile_ws_url(lan)
        {
            routes.push((MobileRouteKind::LanDirect, url));
        }
        if let Some(ref relay) = self.invite.relay_url {
            let mailbox_id = compute_relay_mailbox_id(
                &self.invite.runtime_id,
                &self.invite.runtime_public_key_b64,
            );
            if let Some(url) =
                build_relay_client_ws_url(relay, &mailbox_id, self.relay_token.as_deref())
            {
                routes.push((MobileRouteKind::BlindRelay, url));
            }
        }
        routes
    }

    /// Runs `Noise_XX` pairing against candidate routes (LAN first, then Relay).
    /// Invokes `on_sas_ready` with the verified 6-digit SAS code once mutual keys are authenticated.
    pub async fn pair<F, Fut>(&self, mut on_sas_ready: F) -> TransportResult<PairingOutcome>
    where
        F: FnMut(String) -> Fut,
        Fut: Future<Output = ()>,
    {
        let routes = self.candidate_routes();
        if routes.is_empty() {
            return Err(TransportError::NoAvailableRoute);
        }
        let mut last_err = TransportError::NoAvailableRoute;
        for (route, url) in routes {
            match self.pair_via(route, &url, &mut on_sas_ready).await {
                Ok(outcome) => return Ok(outcome),
                Err(err @ TransportError::ServerRejected { .. })
                | Err(err @ TransportError::PubkeyMismatch) => return Err(err),
                Err(err) => last_err = err,
            }
        }
        Err(last_err)
    }

    async fn pair_via<F, Fut>(
        &self,
        route: MobileRouteKind,
        ws_url: &str,
        on_sas_ready: &mut F,
    ) -> TransportResult<PairingOutcome>
    where
        F: FnMut(String) -> Fut,
        Fut: Future<Output = ()>,
    {
        let (mut ws, _) = tokio::time::timeout(Duration::from_secs(10), connect_async(ws_url))
            .await
            .map_err(|_| TransportError::Network("配对 WebSocket 连接超时".to_string()))?
            .map_err(|e| TransportError::Network(format!("配对 WebSocket 连接失败: {e}")))?;

        let mut hs = NoiseHandshake::new(NoiseHandshakeOptions {
            pattern: NoisePattern::XX,
            role: NoiseRole::Initiator,
            local_static: self.client_keys.clone(),
            remote_static_public_key: None,
            prologue: Some(MANGOSTEEN_NOISE_PROLOGUE.to_vec()),
            generate_ephemeral: None,
        })
        .map_err(|e| TransportError::Crypto(e.to_string()))?;

        // Msg 1: -> e { inviteId, clientName }
        let p1 = serde_json::to_vec(&json!({
            "inviteId": self.invite.invite_id,
            "clientName": self.client_name,
        }))
        .map_err(|e| TransportError::Serialization(e.to_string()))?;
        let m1 = hs
            .write_message(&p1)
            .map_err(|e| TransportError::Crypto(e.to_string()))?;
        ws.send(Message::Binary(
            frame_wire(MOBILE_WIRE_PAIR_HS, &m1.message).into(),
        ))
        .await
        .map_err(|e| TransportError::Network(e.to_string()))?;

        // Msg 2: <- e, ee, s, es
        let raw2 = recv_binary_frame(&mut ws, Duration::from_secs(15)).await?;
        let (&tag2, body2) = raw2.split_first().ok_or(TransportError::NotConnected)?;
        if tag2 == MOBILE_WIRE_CONTROL_ERR {
            let err: MobileControlError = serde_json::from_slice(body2)
                .map_err(|e| TransportError::Serialization(e.to_string()))?;
            return Err(TransportError::ServerRejected {
                code: err.code,
                message: err.message,
            });
        }
        if tag2 != MOBILE_WIRE_PAIR_HS {
            return Err(TransportError::ServerRejected {
                code: "invalid_frame".to_string(),
                message: "握手响应帧类型异常".to_string(),
            });
        }

        hs.read_message(body2)
            .map_err(|e| TransportError::Crypto(e.to_string()))?;
        if hs.remote_static_public_key() != Some(&self.invite.runtime_public_key) {
            return Err(TransportError::PubkeyMismatch);
        }

        // Msg 3: -> s, se { clientName }
        let p3 = serde_json::to_vec(&json!({ "clientName": self.client_name }))
            .map_err(|e| TransportError::Serialization(e.to_string()))?;
        let m3 = hs
            .write_message(&p3)
            .map_err(|e| TransportError::Crypto(e.to_string()))?;
        let mut transport = m3.transport.ok_or(TransportError::NotConnected)?;
        ws.send(Message::Binary(
            frame_wire(MOBILE_WIRE_PAIR_HS, &m3.message).into(),
        ))
        .await
        .map_err(|e| TransportError::Network(e.to_string()))?;

        let sas = transport.sas_code();
        on_sas_ready(sas.clone()).await;

        // Wait for host approval / rejection over the encrypted Noise transport channel.
        loop {
            let frame = recv_binary_frame(&mut ws, Duration::from_secs(120)).await?;
            let (&tag, body) = frame.split_first().ok_or(TransportError::NotConnected)?;
            if tag == MOBILE_WIRE_CONTROL_ERR {
                let err: MobileControlError = serde_json::from_slice(body)
                    .map_err(|e| TransportError::Serialization(e.to_string()))?;
                return Err(TransportError::ServerRejected {
                    code: err.code,
                    message: err.message,
                });
            }
            if tag != MOBILE_WIRE_TRANSPORT {
                continue;
            }
            let pt = transport
                .decrypt(body)
                .map_err(|e| TransportError::Crypto(e.to_string()))?;
            let obj: Value = serde_json::from_slice(&pt)
                .map_err(|e| TransportError::Serialization(e.to_string()))?;
            let msg_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
            if msg_type == "pair_approved" {
                let client_id = obj
                    .get("clientId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let runtime_id = obj
                    .get("runtimeId")
                    .and_then(Value::as_str)
                    .unwrap_or(&self.invite.runtime_id)
                    .to_string();
                let host_name = obj
                    .get("hostName")
                    .and_then(Value::as_str)
                    .unwrap_or("Mangosteen")
                    .to_string();
                let policy = obj
                    .get("policy")
                    .cloned()
                    .and_then(|v| serde_json::from_value::<MobileClientPolicy>(v).ok())
                    .unwrap_or_default();
                let _ = ws.close(None).await;
                return Ok(PairingOutcome {
                    client_id,
                    runtime_id,
                    host_name,
                    policy,
                    sas_code: sas,
                    route,
                });
            }
            if msg_type == "pair_rejected" {
                let reason = obj
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("电脑端已拒绝此配对请求")
                    .to_string();
                let _ = ws.close(None).await;
                return Err(TransportError::ServerRejected {
                    code: "pair_rejected".to_string(),
                    message: reason,
                });
            }
        }
    }
}

async fn recv_binary_frame<S>(ws: &mut S, timeout: Duration) -> TransportResult<Vec<u8>>
where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(TransportError::Network("等待 WebSocket 帧超时".to_string()));
        }
        let next = tokio::time::timeout(remaining, ws.next())
            .await
            .map_err(|_| TransportError::Network("等待 WebSocket 帧超时".to_string()))?;
        match next {
            Some(Ok(Message::Binary(data))) => return Ok(data.to_vec()),
            Some(Ok(Message::Text(text))) => return Ok(text.as_bytes().to_vec()),
            Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_))) | None => return Err(TransportError::NotConnected),
            Some(Err(e)) => return Err(TransportError::Network(e.to_string())),
            Some(Ok(Message::Frame(_))) => continue,
        }
    }
}

/// Handshake acknowledgement returned inside `Noise_IK` message 2 by the host runtime.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSessionAck {
    pub runtime_id: String,
    pub instance_nonce: String,
    pub host_name: String,
    pub client_id: String,
    #[serde(default)]
    pub policy: MobileClientPolicy,
    #[serde(default)]
    pub current_seq: u64,
}

enum NoiseDriverCommand {
    Rpc {
        req_id: String,
        method: String,
        path: String,
        idempotency_key: Option<String>,
        body: Option<Value>,
        reply: oneshot::Sender<TransportResult<MobileRpcResponse>>,
    },
    ResumeEvents {
        instance_nonce: Option<String>,
        since_seq: Option<u64>,
        reply: oneshot::Sender<TransportResult<()>>,
    },
    Ping {
        reply: oneshot::Sender<TransportResult<u64>>,
    },
    Disconnect,
}

struct ChunkReassembly {
    total: usize,
    parts: HashMap<usize, Vec<u8>>,
}

struct ActiveNoiseConnection {
    cmd_tx: mpsc::UnboundedSender<NoiseDriverCommand>,
    abort: AbortHandle,
    ack: MobileSessionAck,
    route: MobileRouteKind,
}

struct NoiseMobileInner {
    endpoint: RwLock<PairedRuntimeEndpoint>,
    discovered_lan_address: RwLock<Option<String>>,
    last_working_route: RwLock<Option<MobileRouteKind>>,
    client_keys: X25519KeyPair,
    state: RwLock<MobileConnectionState>,
    active: AsyncMutex<Option<ActiveNoiseConnection>>,
    req_counter: AtomicU64,
    event_tx: broadcast::Sender<TransportEvent>,
}

/// Native Rust `Noise_IK_25519_AESGCM_SHA256` 1-RTT client transport over direct LAN `/ws/mobile`
/// OR `mgs-relay`, implementing [`HubTransport`] for direct use by `mgs-ffi` / `apps/ios`.
#[derive(Clone)]
pub struct NoiseMobileTransport {
    inner: Arc<NoiseMobileInner>,
}

impl NoiseMobileTransport {
    pub fn new(
        endpoint: PairedRuntimeEndpoint,
        client_keys: X25519KeyPair,
        discovered_lan_address: Option<String>,
    ) -> Self {
        let (event_tx, _) = broadcast::channel(512);
        Self {
            inner: Arc::new(NoiseMobileInner {
                endpoint: RwLock::new(endpoint),
                discovered_lan_address: RwLock::new(discovered_lan_address),
                last_working_route: RwLock::new(None),
                client_keys,
                state: RwLock::new(MobileConnectionState::Offline { reason: None }),
                active: AsyncMutex::new(None),
                req_counter: AtomicU64::new(0),
                event_tx,
            }),
        }
    }

    pub fn update_endpoint(
        &self,
        endpoint: PairedRuntimeEndpoint,
        discovered_lan_address: Option<String>,
    ) {
        if let Ok(mut guard) = self.inner.endpoint.write() {
            *guard = endpoint;
        }
        if discovered_lan_address.is_some()
            && let Ok(mut guard) = self.inner.discovered_lan_address.write()
        {
            *guard = discovered_lan_address;
        }
    }

    pub fn state(&self) -> MobileConnectionState {
        self.inner
            .state
            .read()
            .map(|g| g.clone())
            .unwrap_or(MobileConnectionState::Offline { reason: None })
    }

    pub async fn session_ack(&self) -> Option<MobileSessionAck> {
        self.inner
            .active
            .lock()
            .await
            .as_ref()
            .map(|c| c.ack.clone())
    }

    pub async fn active_route(&self) -> Option<MobileRouteKind> {
        self.inner.active.lock().await.as_ref().map(|c| c.route)
    }

    fn set_state(&self, next: MobileConnectionState) {
        if let Ok(mut guard) = self.inner.state.write() {
            *guard = next;
        }
    }

    /// Establishes a 1-RTT `Noise_IK` session over candidate routes (LAN direct or Blind Relay).
    pub async fn connect(&self) -> TransportResult<MobileSessionAck> {
        self.disconnect_internal(false).await;
        self.set_state(MobileConnectionState::Connecting);

        let endpoint = self
            .inner
            .endpoint
            .read()
            .map_err(|_| TransportError::Internal("endpoint lock poisoned".to_string()))?
            .clone();
        let discovered_lan = self
            .inner
            .discovered_lan_address
            .read()
            .ok()
            .and_then(|g| g.clone());
        let preferred = self.inner.last_working_route.read().ok().and_then(|g| *g);

        let routes = MobileTransportRouting::candidate_routes(
            &endpoint,
            discovered_lan.as_deref(),
            preferred,
        );
        if routes.is_empty() {
            self.set_state(MobileConnectionState::Offline {
                reason: Some("未配置可用连接路径".to_string()),
            });
            return Err(TransportError::NoAvailableRoute);
        }

        let server_pub_vec = from_base64_url(&endpoint.runtime_public_key_b64)
            .map_err(|e| TransportError::Crypto(format!("无效设备公钥: {e}")))?;
        if server_pub_vec.len() != NOISE_DHLEN {
            return Err(TransportError::Crypto(
                "设备公钥长度必须为 32 字节".to_string(),
            ));
        }
        let mut server_pub = [0u8; NOISE_DHLEN];
        server_pub.copy_from_slice(&server_pub_vec);

        let mut last_err = TransportError::NoAvailableRoute;
        for (route, ws_url) in routes {
            match self.connect_route(&ws_url, server_pub, &endpoint).await {
                Ok((ack, rtt_ms, cmd_tx, abort)) => {
                    if let Ok(mut guard) = self.inner.last_working_route.write() {
                        *guard = Some(route);
                    }
                    self.set_state(MobileConnectionState::Online {
                        route,
                        rtt_ms: Some(rtt_ms),
                    });
                    *self.inner.active.lock().await = Some(ActiveNoiseConnection {
                        cmd_tx,
                        abort,
                        ack: ack.clone(),
                        route,
                    });
                    let _ = self.inner.event_tx.send(TransportEvent::Connected {
                        route: Some(route),
                        rtt_ms: Some(rtt_ms),
                    });
                    return Ok(ack);
                }
                Err(err) if err.server_code() == Some("client_revoked") => {
                    return Err(err);
                }
                Err(err) => {
                    last_err = err;
                }
            }
        }

        self.set_state(MobileConnectionState::Offline {
            reason: Some(last_err.to_string()),
        });
        Err(last_err)
    }

    async fn connect_route(
        &self,
        ws_url: &str,
        server_pub: [u8; NOISE_DHLEN],
        endpoint: &PairedRuntimeEndpoint,
    ) -> TransportResult<(
        MobileSessionAck,
        u64,
        mpsc::UnboundedSender<NoiseDriverCommand>,
        AbortHandle,
    )> {
        let started = Instant::now();
        let (mut ws, _) = tokio::time::timeout(Duration::from_secs(12), connect_async(ws_url))
            .await
            .map_err(|_| TransportError::Network("建立 Noise WebSocket 超时".to_string()))?
            .map_err(|e| TransportError::Network(format!("建立 Noise WebSocket 失败: {e}")))?;

        let mut hs = NoiseHandshake::new(NoiseHandshakeOptions {
            pattern: NoisePattern::IK,
            role: NoiseRole::Initiator,
            local_static: self.inner.client_keys.clone(),
            remote_static_public_key: Some(server_pub.to_vec()),
            prologue: Some(MANGOSTEEN_NOISE_PROLOGUE.to_vec()),
            generate_ephemeral: None,
        })
        .map_err(|e| TransportError::Crypto(e.to_string()))?;

        let m1_payload = serde_json::to_vec(&json!({
            "appVersion": endpoint.app_version,
            "deviceName": endpoint.device_name,
        }))
        .map_err(|e| TransportError::Serialization(e.to_string()))?;
        let m1 = hs
            .write_message(&m1_payload)
            .map_err(|e| TransportError::Crypto(e.to_string()))?;
        ws.send(Message::Binary(
            frame_wire(MOBILE_WIRE_SESSION_HS, &m1.message).into(),
        ))
        .await
        .map_err(|e| TransportError::Network(e.to_string()))?;

        let raw_reply = recv_binary_frame(&mut ws, Duration::from_secs(12)).await?;
        let (&tag, body) = raw_reply
            .split_first()
            .ok_or(TransportError::NotConnected)?;
        if tag == MOBILE_WIRE_CONTROL_ERR {
            let err: MobileControlError = serde_json::from_slice(body)
                .map_err(|e| TransportError::Serialization(e.to_string()))?;
            let _ = ws.close(None).await;
            if err.code == "client_revoked" {
                self.set_state(MobileConnectionState::Revoked {
                    reason: err.message.clone(),
                });
                let _ = self.inner.event_tx.send(TransportEvent::AuthRevoked {
                    reason: err.message.clone(),
                });
            }
            return Err(TransportError::ServerRejected {
                code: err.code,
                message: err.message,
            });
        }
        if tag != MOBILE_WIRE_SESSION_HS {
            let _ = ws.close(None).await;
            return Err(TransportError::ServerRejected {
                code: "invalid_frame".to_string(),
                message: "握手响应帧类型异常".to_string(),
            });
        }

        let r2 = hs
            .read_message(body)
            .map_err(|e| TransportError::Crypto(e.to_string()))?;
        let noise_tx = r2.transport.ok_or(TransportError::NotConnected)?;
        let ack: MobileSessionAck = serde_json::from_slice(&r2.payload)
            .map_err(|e| TransportError::Serialization(format!("解析会话握手响应失败: {e}")))?;
        let rtt_ms = started.elapsed().as_millis() as u64;

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let inner_driver = Arc::clone(&self.inner);
        let handle = tokio::spawn(async move {
            run_noise_session_driver(inner_driver, ws, noise_tx, cmd_rx).await;
        });

        Ok((ack, rtt_ms, cmd_tx, handle.abort_handle()))
    }

    /// Reconnects with bounded exponential backoff (stops immediately if revoked).
    pub async fn reconnect_with_backoff(
        &self,
        max_attempts: usize,
        initial_delay: Duration,
        max_delay: Duration,
    ) -> TransportResult<MobileSessionAck> {
        let attempts = max_attempts.max(1);
        let mut delay = initial_delay;
        let mut last_err = TransportError::NotConnected;
        for attempt in 0..attempts {
            match self.connect().await {
                Ok(ack) => return Ok(ack),
                Err(err) if err.server_code() == Some("client_revoked") => {
                    return Err(err);
                }
                Err(err) => {
                    last_err = err;
                    if attempt + 1 < attempts {
                        tokio::time::sleep(delay).await;
                        delay = (delay * 2).min(max_delay);
                    }
                }
            }
        }
        Err(last_err)
    }

    pub async fn disconnect(&self) {
        self.disconnect_internal(true).await;
    }

    async fn disconnect_internal(&self, emit_offline: bool) {
        let active = self.inner.active.lock().await.take();
        if let Some(conn) = active {
            let _ = conn.cmd_tx.send(NoiseDriverCommand::Disconnect);
            conn.abort.abort();
        }
        if emit_offline {
            if !self.state().is_revoked() {
                self.set_state(MobileConnectionState::Offline { reason: None });
            }
            let _ = self
                .inner
                .event_tx
                .send(TransportEvent::Disconnected { reason: None });
        }
    }

    /// Sends a single Mobile V1 RPC request over the encrypted Noise tunnel, automatically
    /// chunking requests > 44 KiB and reassembling chunked responses.
    pub async fn rpc_request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        idempotency_key: Option<String>,
    ) -> TransportResult<MobileRpcResponse> {
        let cmd_tx = {
            let guard = self.inner.active.lock().await;
            guard
                .as_ref()
                .map(|c| c.cmd_tx.clone())
                .ok_or(TransportError::NotConnected)?
        };
        let seq = self.inner.req_counter.fetch_add(1, Ordering::Relaxed) + 1;
        let req_id = format!("mgs-{seq}");
        let (reply_tx, reply_rx) = oneshot::channel();
        cmd_tx
            .send(NoiseDriverCommand::Rpc {
                req_id,
                method: method.trim().to_ascii_uppercase(),
                path: path.to_string(),
                idempotency_key,
                body,
                reply: reply_tx,
            })
            .map_err(|_| TransportError::NotConnected)?;

        let resp = reply_rx.await.map_err(|_| TransportError::NotConnected)??;
        if !(200..300).contains(&resp.status) {
            return Err(extract_remote_error(resp.status, &resp.body));
        }
        Ok(resp)
    }

    pub async fn resume_events(
        &self,
        instance_nonce: Option<&str>,
        since_seq: Option<u64>,
    ) -> TransportResult<()> {
        let cmd_tx = {
            let guard = self.inner.active.lock().await;
            guard
                .as_ref()
                .map(|c| c.cmd_tx.clone())
                .ok_or(TransportError::NotConnected)?
        };
        let (reply_tx, reply_rx) = oneshot::channel();
        cmd_tx
            .send(NoiseDriverCommand::ResumeEvents {
                instance_nonce: instance_nonce.map(ToString::to_string),
                since_seq,
                reply: reply_tx,
            })
            .map_err(|_| TransportError::NotConnected)?;
        reply_rx.await.map_err(|_| TransportError::NotConnected)?
    }

    pub async fn ping(&self) -> TransportResult<u64> {
        let cmd_tx = {
            let guard = self.inner.active.lock().await;
            guard
                .as_ref()
                .map(|c| c.cmd_tx.clone())
                .ok_or(TransportError::NotConnected)?
        };
        let (reply_tx, reply_rx) = oneshot::channel();
        cmd_tx
            .send(NoiseDriverCommand::Ping { reply: reply_tx })
            .map_err(|_| TransportError::NotConnected)?;
        reply_rx.await.map_err(|_| TransportError::NotConnected)?
    }

    fn auto_idempotency_key(&self) -> String {
        format!("mgs-idemp-{}", Uuid::new_v4().simple())
    }
}

async fn run_noise_session_driver<S>(
    inner: Arc<NoiseMobileInner>,
    ws: S,
    mut noise: NoiseTransport,
    mut cmd_rx: mpsc::UnboundedReceiver<NoiseDriverCommand>,
) where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
        + futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error>
        + Unpin
        + Send
        + 'static,
{
    let (mut ws_sink, mut ws_stream) = ws.split();
    let mut pending_rpcs: HashMap<String, oneshot::Sender<TransportResult<MobileRpcResponse>>> =
        HashMap::new();
    let mut chunk_buffers: HashMap<String, ChunkReassembly> = HashMap::new();
    let mut pending_ping: Option<(Instant, oneshot::Sender<TransportResult<u64>>)> = None;
    let mut disconnect_reason: Option<String> = None;

    loop {
        tokio::select! {
            cmd = cmd_rx.recv() => {
                let Some(cmd) = cmd else {
                    break;
                };
                match cmd {
                    NoiseDriverCommand::Disconnect => {
                        let _ = ws_sink.close().await;
                        break;
                    }
                    NoiseDriverCommand::Rpc { req_id, method, path, idempotency_key, body, reply } => {
                        let mut payload = json!({
                            "type": "rpc_req",
                            "reqId": req_id,
                            "method": method,
                            "path": path,
                        });
                        if let Some(obj) = payload.as_object_mut() {
                            if let Some(key) = idempotency_key {
                                obj.insert("idempotencyKey".into(), json!(key));
                            }
                            if let Some(b) = body {
                                obj.insert("body".into(), b);
                            }
                        }
                        let raw_json = match serde_json::to_vec(&payload) {
                            Ok(b) => b,
                            Err(e) => {
                                let _ = reply.send(Err(TransportError::Serialization(e.to_string())));
                                continue;
                            }
                        };
                        let frames = match MobileTransportChunking::split_outgoing_request(&req_id, &raw_json) {
                            Ok(f) => f,
                            Err(e) => {
                                let _ = reply.send(Err(e));
                                continue;
                            }
                        };
                        let mut encrypted = Vec::with_capacity(frames.len());
                        let mut enc_err = None;
                        for frame in frames {
                            match noise.encrypt(&frame) {
                                Ok(ct) => encrypted.push(frame_wire(MOBILE_WIRE_TRANSPORT, &ct)),
                                Err(e) => {
                                    enc_err = Some(TransportError::Crypto(e.to_string()));
                                    break;
                                }
                            }
                        }
                        if let Some(e) = enc_err {
                            let _ = reply.send(Err(e));
                            continue;
                        }
                        pending_rpcs.insert(req_id.clone(), reply);
                        let mut send_failed = None;
                        for wire in encrypted {
                            if let Err(e) = ws_sink.send(Message::Binary(wire.into())).await {
                                send_failed = Some(e.to_string());
                                break;
                            }
                        }
                        if let Some(err_str) = send_failed {
                            if let Some(tx) = pending_rpcs.remove(&req_id) {
                                let _ = tx.send(Err(TransportError::Network(err_str.clone())));
                            }
                            disconnect_reason = Some(err_str);
                            break;
                        }
                    }
                    NoiseDriverCommand::ResumeEvents { instance_nonce, since_seq, reply } => {
                        let mut obj = json!({ "type": "stream_resume" });
                        if let Some(map) = obj.as_object_mut() {
                            if let Some(n) = instance_nonce {
                                map.insert("instanceNonce".into(), json!(n));
                            }
                            if let Some(s) = since_seq {
                                map.insert("sinceSeq".into(), json!(s));
                            }
                        }
                        let raw = serde_json::to_vec(&obj).unwrap_or_default();
                        match noise.encrypt(&raw) {
                            Ok(ct) => {
                                let res = ws_sink
                                    .send(Message::Binary(frame_wire(MOBILE_WIRE_TRANSPORT, &ct).into()))
                                    .await
                                    .map_err(|e| TransportError::Network(e.to_string()));
                                let _ = reply.send(res);
                            }
                            Err(e) => {
                                let _ = reply.send(Err(TransportError::Crypto(e.to_string())));
                            }
                        }
                    }
                    NoiseDriverCommand::Ping { reply } => {
                        let started = Instant::now();
                        let raw = serde_json::to_vec(&json!({ "type": "ping", "ts": now_ms() }))
                            .unwrap_or_default();
                        match noise.encrypt(&raw) {
                            Ok(ct) => {
                                if let Some((_, prev)) = pending_ping.replace((started, reply)) {
                                    let _ = prev.send(Err(TransportError::Cancelled));
                                }
                                if let Err(e) = ws_sink
                                    .send(Message::Binary(frame_wire(MOBILE_WIRE_TRANSPORT, &ct).into()))
                                    .await
                                {
                                    if let Some((_, tx)) = pending_ping.take() {
                                        let _ = tx.send(Err(TransportError::Network(e.to_string())));
                                    }
                                    disconnect_reason = Some(e.to_string());
                                    break;
                                }
                            }
                            Err(e) => {
                                let _ = reply.send(Err(TransportError::Crypto(e.to_string())));
                            }
                        }
                    }
                }
            }
            incoming = ws_stream.next() => {
                match incoming {
                    Some(Ok(Message::Binary(data))) => {
                        if let Err(err) = handle_incoming_noise_frame(
                            &inner,
                            &mut noise,
                            &data,
                            &mut pending_rpcs,
                            &mut chunk_buffers,
                            &mut pending_ping,
                        ) {
                            disconnect_reason = Some(err.to_string());
                            break;
                        }
                    }
                    Some(Ok(Message::Text(text))) => {
                        if let Err(err) = handle_incoming_noise_frame(
                            &inner,
                            &mut noise,
                            text.as_bytes(),
                            &mut pending_rpcs,
                            &mut chunk_buffers,
                            &mut pending_ping,
                        ) {
                            disconnect_reason = Some(err.to_string());
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = ws_sink.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(frame))) => {
                        disconnect_reason = frame.map(|f| f.reason.to_string());
                        break;
                    }
                    Some(Err(err)) => {
                        disconnect_reason = Some(err.to_string());
                        break;
                    }
                    None => break,
                    Some(Ok(Message::Frame(_))) => {}
                }
            }
        }
    }

    for (_, tx) in pending_rpcs.drain() {
        let _ = tx.send(Err(TransportError::NotConnected));
    }
    if let Some((_, tx)) = pending_ping.take() {
        let _ = tx.send(Err(TransportError::NotConnected));
    }
    if let Ok(mut st) = inner.state.write()
        && !st.is_revoked()
    {
        *st = MobileConnectionState::Offline {
            reason: disconnect_reason.clone(),
        };
    }
    let _ = inner.event_tx.send(TransportEvent::Disconnected {
        reason: disconnect_reason,
    });
}

fn handle_incoming_noise_frame(
    inner: &Arc<NoiseMobileInner>,
    noise: &mut NoiseTransport,
    data: &[u8],
    pending_rpcs: &mut HashMap<String, oneshot::Sender<TransportResult<MobileRpcResponse>>>,
    chunk_buffers: &mut HashMap<String, ChunkReassembly>,
    pending_ping: &mut Option<(Instant, oneshot::Sender<TransportResult<u64>>)>,
) -> TransportResult<()> {
    let (&tag, body) = data.split_first().ok_or(TransportError::NotConnected)?;
    if tag == MOBILE_WIRE_CONTROL_ERR {
        let err: MobileControlError = serde_json::from_slice(body)
            .map_err(|e| TransportError::Serialization(e.to_string()))?;
        if err.code == "client_revoked" {
            if let Ok(mut st) = inner.state.write() {
                *st = MobileConnectionState::Revoked {
                    reason: err.message.clone(),
                };
            }
            let _ = inner.event_tx.send(TransportEvent::AuthRevoked {
                reason: err.message.clone(),
            });
        }
        return Err(TransportError::ServerRejected {
            code: err.code,
            message: err.message,
        });
    }
    if tag != MOBILE_WIRE_TRANSPORT {
        return Ok(());
    }
    let pt = noise
        .decrypt(body)
        .map_err(|e| TransportError::Crypto(e.to_string()))?;
    dispatch_decrypted_mobile_json(inner, &pt, pending_rpcs, chunk_buffers, pending_ping)
}

fn dispatch_decrypted_mobile_json(
    inner: &Arc<NoiseMobileInner>,
    json_data: &[u8],
    pending_rpcs: &mut HashMap<String, oneshot::Sender<TransportResult<MobileRpcResponse>>>,
    chunk_buffers: &mut HashMap<String, ChunkReassembly>,
    pending_ping: &mut Option<(Instant, oneshot::Sender<TransportResult<u64>>)>,
) -> TransportResult<()> {
    let obj: Value = serde_json::from_slice(json_data)
        .map_err(|e| TransportError::Serialization(e.to_string()))?;
    let msg_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    match msg_type {
        "rpc_res" => {
            let Some(req_id) = obj.get("reqId").and_then(Value::as_str) else {
                return Ok(());
            };
            let status = obj.get("status").and_then(Value::as_u64).unwrap_or(500) as u16;
            let body = obj.get("body").cloned().unwrap_or(Value::Null);
            let replayed = obj.get("replayed").and_then(Value::as_bool);
            if let Some(tx) = pending_rpcs.remove(req_id) {
                let _ = tx.send(Ok(MobileRpcResponse {
                    req_id: req_id.to_string(),
                    status,
                    body,
                    replayed,
                }));
            }
        }
        "rpc_res_chunk" => {
            let Some(req_id) = obj.get("reqId").and_then(Value::as_str) else {
                return Ok(());
            };
            let Some(index) = obj.get("index").and_then(Value::as_u64).map(|v| v as usize) else {
                return Ok(());
            };
            let Some(total) = obj.get("total").and_then(Value::as_u64).map(|v| v as usize) else {
                return Ok(());
            };
            let Some(data_b64) = obj.get("dataB64").and_then(Value::as_str) else {
                return Ok(());
            };
            let part = BASE64_STANDARD
                .decode(data_b64)
                .map_err(|e| TransportError::Serialization(format!("分块 Base64 解析失败: {e}")))?;
            let buf = chunk_buffers
                .entry(req_id.to_string())
                .or_insert_with(|| ChunkReassembly {
                    total,
                    parts: HashMap::new(),
                });
            buf.parts.insert(index, part);
            if buf.parts.len() == buf.total
                && let Some(done) = chunk_buffers.remove(req_id)
            {
                let mut assembled = Vec::new();
                for i in 0..done.total {
                    if let Some(chunk) = done.parts.get(&i) {
                        assembled.extend_from_slice(chunk);
                    }
                }
                dispatch_decrypted_mobile_json(
                    inner,
                    &assembled,
                    pending_rpcs,
                    chunk_buffers,
                    pending_ping,
                )?;
            }
        }
        "pong" => {
            if let Some((started, tx)) = pending_ping.take() {
                let _ = tx.send(Ok(started.elapsed().as_millis() as u64));
            }
        }
        "stream_event" => {
            let seq = obj.get("seq").and_then(Value::as_u64);
            let instance_nonce = obj
                .get("instanceNonce")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let payload = obj.get("event").cloned().unwrap_or(Value::Null);
            let event_type = payload
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let _ = inner.event_tx.send(TransportEvent::HubEvent {
                seq,
                instance_nonce,
                event_type,
                payload,
            });
        }
        "stream_caught_up" => {
            let _ = inner.event_tx.send(TransportEvent::CaughtUp {
                instance_nonce: obj
                    .get("instanceNonce")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                current_seq: obj.get("currentSeq").and_then(Value::as_u64).unwrap_or(0),
            });
        }
        "stream_resync" => {
            let _ = inner.event_tx.send(TransportEvent::ResyncRequired {
                reason: obj
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("resync")
                    .to_string(),
                instance_nonce: obj
                    .get("instanceNonce")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                current_seq: obj.get("currentSeq").and_then(Value::as_u64).unwrap_or(0),
            });
        }
        "auth_revoked" => {
            let reason = obj
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("revoked_by_host")
                .to_string();
            if let Ok(mut st) = inner.state.write() {
                *st = MobileConnectionState::Revoked {
                    reason: reason.clone(),
                };
            }
            let _ = inner.event_tx.send(TransportEvent::AuthRevoked { reason });
        }
        _ => {}
    }
    Ok(())
}

impl HubTransport for NoiseMobileTransport {
    fn fetch_hub_state(&self) -> TransportFuture<'_, TransportResult<Value>> {
        Box::pin(async move {
            let res = self.rpc_request("GET", "/v1/snapshot", None, None).await?;
            Ok(res.body)
        })
    }

    fn fetch_attention(&self) -> TransportFuture<'_, TransportResult<Value>> {
        Box::pin(async move {
            let res = self.rpc_request("GET", "/v1/snapshot", None, None).await?;
            let elicitations = res
                .body
                .get("pendingElicitations")
                .cloned()
                .unwrap_or_else(|| json!([]));
            let inbox = res
                .body
                .get("inbox")
                .cloned()
                .unwrap_or_else(|| json!({ "attention": [], "running": [] }));
            Ok(json!({
                "runtimeId": res.body.get("runtimeId").cloned().unwrap_or(Value::Null),
                "inbox": inbox,
                "elicitations": elicitations,
            }))
        })
    }

    fn list_tasks<'a>(
        &'a self,
        project_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!("/v1/projects/{}/tasks", encode_path_segment(project_id));
        Box::pin(async move {
            let res = self.rpc_request("GET", &path, None, None).await?;
            Ok(res.body)
        })
    }

    fn get_task_detail<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!(
            "/v1/projects/{}/tasks/{task_id}",
            encode_path_segment(project_id)
        );
        Box::pin(async move {
            let res = self.rpc_request("GET", &path, None, None).await?;
            Ok(res.body)
        })
    }

    fn create_task<'a>(
        &'a self,
        project_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!("/v1/projects/{}/tasks", encode_path_segment(project_id));
        let key = self.auto_idempotency_key();
        Box::pin(async move {
            let res = self
                .rpc_request("POST", &path, Some(body), Some(key))
                .await?;
            Ok(res.body)
        })
    }

    fn send_turn<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!(
            "/v1/projects/{}/tasks/{task_id}/turns",
            encode_path_segment(project_id)
        );
        let key = self.auto_idempotency_key();
        Box::pin(async move {
            let res = self
                .rpc_request("POST", &path, Some(body), Some(key))
                .await?;
            Ok(res.body)
        })
    }

    fn cancel_run<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!(
            "/v1/projects/{}/tasks/{task_id}/stop",
            encode_path_segment(project_id)
        );
        Box::pin(async move {
            let res = self
                .rpc_request("POST", &path, Some(json!({})), None)
                .await?;
            Ok(res.body)
        })
    }

    fn resolve_elicitation<'a>(
        &'a self,
        run_id: &'a str,
        elicitation_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!("/v1/runs/{run_id}/elicitations/{elicitation_id}");
        let key = self.auto_idempotency_key();
        Box::pin(async move {
            let res = self
                .rpc_request("POST", &path, Some(body), Some(key))
                .await?;
            Ok(res.body)
        })
    }

    fn get_task_diff<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!(
            "/v1/projects/{}/tasks/{task_id}/diff",
            encode_path_segment(project_id)
        );
        Box::pin(async move {
            let res = self.rpc_request("GET", &path, None, None).await?;
            Ok(res.body)
        })
    }

    fn run_checks<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let path = format!(
            "/v1/projects/{}/tasks/{task_id}/checks",
            encode_path_segment(project_id)
        );
        let key = self.auto_idempotency_key();
        Box::pin(async move {
            let res = self
                .rpc_request("POST", &path, Some(body), Some(key))
                .await?;
            Ok(res.body)
        })
    }

    fn deliver_task<'a>(
        &'a self,
        project_id: &'a str,
        task_id: &'a str,
        action: &'a str,
        body: Value,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        Box::pin(async move {
            let clean_action = normalize_deliver_action(action)?;
            let path = format!(
                "/v1/projects/{}/tasks/{task_id}/deliver/{clean_action}",
                encode_path_segment(project_id)
            );
            let idemp = if clean_action == "suggest" {
                None
            } else {
                Some(self.auto_idempotency_key())
            };
            let res = self.rpc_request("POST", &path, Some(body), idemp).await?;
            Ok(res.body)
        })
    }

    fn http_json_request<'a>(
        &'a self,
        method: &'a str,
        path: &'a str,
        body: Option<Value>,
    ) -> TransportFuture<'a, TransportResult<Value>> {
        let method_upper = method.trim().to_ascii_uppercase();
        let idemp = if matches!(method_upper.as_str(), "POST" | "PUT" | "PATCH" | "DELETE") {
            Some(self.auto_idempotency_key())
        } else {
            None
        };
        Box::pin(async move {
            let res = self.rpc_request(&method_upper, path, body, idemp).await?;
            Ok(res.body)
        })
    }

    fn subscribe_events(&self) -> TransportFuture<'_, TransportResult<TransportSubscription>> {
        Box::pin(async move {
            let mut bcast_rx = self.inner.event_tx.subscribe();
            let (tx, rx) = mpsc::unbounded_channel();
            let handle = tokio::spawn(async move {
                loop {
                    match bcast_rx.recv().await {
                        Ok(ev) => {
                            if tx.send(ev).is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // Automatically trigger `stream_resume` if an active Noise session is already online.
            if let Some(ack) = self.session_ack().await {
                let _ = self
                    .resume_events(Some(&ack.instance_nonce), Some(ack.current_seq))
                    .await;
            }

            Ok(TransportSubscription::new(
                rx,
                Some(Box::new(AbortOnDrop(handle.abort_handle()))),
            ))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lean_mobile_transport_helpers_compile_and_work_without_local_hub() {
        let ep = PairedRuntimeEndpoint::new(
            "11111111-1111-4111-8111-111111111111",
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            Some("192.168.1.50:4318".into()),
            Some("https://relay.example.com/v1".into()),
            Some("tok-99".into()),
        );
        let routes = MobileTransportRouting::candidate_routes(&ep, None, None);
        assert_eq!(routes.len(), 2);
        assert_eq!(routes[0].0, MobileRouteKind::LanDirect);
        assert_eq!(routes[1].0, MobileRouteKind::BlindRelay);

        let large = vec![b'z'; MOBILE_MAX_SINGLE_PAYLOAD_BYTES + 1024];
        let chunks = MobileTransportChunking::split_outgoing_request("req-1", &large).unwrap();
        assert_eq!(chunks.len(), 2);

        assert_eq!(
            enforce_scope_local_on_hub_path("/api/hub/state"),
            "/api/hub/state?scope=local"
        );
        assert_eq!(
            enforce_scope_local_on_hub_path("/api/hub/attention"),
            "/api/hub/attention?scope=local"
        );
    }
}
