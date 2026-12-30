//! Primary Hub WebSocket tunnel server for outbound remote execution nodes.
//!
//! Mirrors `src/hub/nodes/node_tunnel_server.ts` with 100% wire, security,
//! multiplexing, streaming, heartbeat, registry-revalidation, and `RemotePromoteBridge` parity.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
use mgs_core::fs::create_dir_all_with_mode;
use mgs_core::runtime_lease::RUNTIME_PROTOCOL_VERSION;
use mgs_protocol::{
    MangosteenError, MangosteenErrorCode, MangosteenResult, PendingElicitationItem,
};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio::task::AbortHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tracing::warn;
use uuid::Uuid;

use crate::promote::{
    BoxPromoteFuture, RemoteProjectInfo, RemotePromoteBridge, RemoteUploadFile,
    RemoteUploadedAttachment,
};
use crate::registry::resolve_hub_dir;

use super::node_registry::{
    NodeCacheUpdate, get_registered_node, list_registered_nodes, update_registered_node_cache,
    verify_registered_node_token,
};
use super::types::{
    HubToNodeFrame, LOCAL_NODE_ID, NODE_PROTOCOL_VERSION, NodeLiveRunSnapshot, NodeProjectSnapshot,
    NodeRuntimeSnapshot, NodeSummary, NodeToHubFrame, StoredNodeMeta, StreamOpenPayload,
    TunnelHttpBody, TunnelHttpRequest, TunnelHttpResponse, format_scoped_project_id,
};

pub const CHUNK_SIZE_BYTES: usize = 64 * 1024;
pub const DEFAULT_HEARTBEAT_MS: u64 = 15_000;
pub const DEFAULT_HEARTBEAT_TIMEOUT_MS: u64 = 45_000;
pub const DEFAULT_HTTP_TIMEOUT_MS: u64 = 60_000;
pub const SESSION_COOKIE: &str = "mgs_session";

const RESPONSE_STREAM_CHANNEL_CAPACITY: usize = 4096;

const HOP_BY_HOP_REQUEST_HEADERS: &[&str] = &[
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "cookie",
    "authorization",
    "origin",
    "referer",
];

const HOP_BY_HOP_RESPONSE_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "transfer-encoding",
    "content-encoding",
    "content-length",
    "set-cookie",
];

const PREVIEW_HOP_BY_HOP_REQUEST_HEADERS: &[&str] = &[
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
];

const PREVIEW_HOP_BY_HOP_RESPONSE_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "transfer-encoding",
    "content-encoding",
    "content-length",
];

const NULL_BODY_STATUSES: &[u16] = &[101, 204, 205, 304];

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_in_header_set(name: &str, list: &[&str]) -> bool {
    let lower = name.to_ascii_lowercase();
    list.iter().any(|&h| h == lower)
}

/// Strips the Mangosteen Hub session cookie (`mgs_session`) from an incoming `Cookie` header
/// while preserving all preview application cookies.
pub fn strip_hub_session_cookie_header(cookie_header: &str) -> Option<String> {
    let target = SESSION_COOKIE.to_ascii_lowercase();
    let kept: Vec<&str> = cookie_header
        .split(';')
        .map(str::trim)
        .filter(|part| {
            if part.is_empty() {
                return false;
            }
            let name = match part.find('=') {
                Some(eq) => part[..eq].trim(),
                None => part.trim(),
            };
            name.to_ascii_lowercase() != target
        })
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(kept.join("; "))
    }
}

/// Returns `true` when a `Set-Cookie` header attempts to set the Hub's `mgs_session` cookie.
pub fn is_hub_session_set_cookie(set_cookie_value: &str) -> bool {
    let name = match set_cookie_value.find('=') {
        Some(eq) => set_cookie_value[..eq].trim(),
        None => set_cookie_value.trim(),
    };
    name.eq_ignore_ascii_case(SESSION_COOKIE)
}

pub fn normalize_optional_runtime_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

pub fn normalize_optional_capabilities(raw: Option<&[String]>) -> Option<Vec<String>> {
    let items = raw?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let trimmed = item.trim();
        if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
            continue;
        }
        out.push(trimmed.to_string());
    }
    Some(out)
}

fn projects_signature(projects: &[NodeProjectSnapshot]) -> String {
    let tuples: Vec<Value> = projects
        .iter()
        .map(|p| {
            json!([
                p.id,
                p.name,
                p.root,
                p.pinned.unwrap_or(false),
                p.initialized,
                p.is_git_repo
            ])
        })
        .collect();
    serde_json::to_string(&tuples).unwrap_or_default()
}

pub fn scope_project_id_for_node(node_id: &str, raw_project_id: &str) -> String {
    let prefix = format!("{node_id}::");
    if raw_project_id.starts_with(&prefix) {
        return raw_project_id.to_string();
    }
    let local_id = match raw_project_id.find("::") {
        Some(idx) => &raw_project_id[idx + 2..],
        None => raw_project_id,
    };
    format_scoped_project_id(node_id, local_id)
}

pub fn scope_event_for_node(node_id: &str, node_name: &str, raw_event: &Value) -> Value {
    let mut out = raw_event.as_object().cloned().unwrap_or_default();
    out.insert("nodeId".to_string(), Value::String(node_id.to_string()));
    out.insert("nodeName".to_string(), Value::String(node_name.to_string()));

    if let Some(pid) = out
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    {
        out.insert(
            "projectId".to_string(),
            Value::String(scope_project_id_for_node(node_id, &pid)),
        );
    }
    if let Some(run_obj) = out.get("run").and_then(Value::as_object).cloned() {
        let mut run = run_obj;
        if let Some(pid) = run
            .get("projectId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
        {
            run.insert(
                "projectId".to_string(),
                Value::String(scope_project_id_for_node(node_id, &pid)),
            );
        }
        run.insert("nodeId".to_string(), Value::String(node_id.to_string()));
        out.insert("run".to_string(), Value::Object(run));
    }
    if let Some(item_obj) = out.get("item").and_then(Value::as_object).cloned() {
        let mut item = item_obj;
        if let Some(pid) = item
            .get("projectId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
        {
            item.insert(
                "projectId".to_string(),
                Value::String(scope_project_id_for_node(node_id, &pid)),
            );
        }
        item.insert("nodeId".to_string(), Value::String(node_id.to_string()));
        out.insert("item".to_string(), Value::Object(item));
    }
    Value::Object(out)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatedProjectSummary {
    #[serde(flatten)]
    pub project: NodeProjectSnapshot,
    pub node_id: String,
    pub node_name: String,
    pub node_online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedRemoteRun {
    #[serde(flatten)]
    pub run: NodeLiveRunSnapshot,
    pub node_id: String,
    pub node_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedRemoteElicitation {
    #[serde(flatten)]
    pub item: PendingElicitationItem,
    pub node_id: String,
    pub node_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthenticatedNodeUpgrade {
    pub node_id: String,
    pub name: String,
    pub token_hash: String,
}

/// Outbound messages emitted by `NodeTunnelServer` to an attached WebSocket transport driver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TunnelOutgoingMessage {
    Text(String),
    Close { code: u16, reason: String },
}

pub type TunnelOpenCallback = Arc<dyn Fn(Option<String>) + Send + Sync>;
pub type TunnelTextCallback = Arc<dyn Fn(String) + Send + Sync>;
pub type TunnelBinaryCallback = Arc<dyn Fn(Vec<u8>) + Send + Sync>;
pub type TunnelCloseCallback = Arc<dyn Fn(Option<u16>, Option<String>) + Send + Sync>;

#[derive(Clone)]
pub struct TunnelStreamCallbacks {
    pub on_open: Option<TunnelOpenCallback>,
    pub on_message: TunnelTextCallback,
    pub on_binary: Option<TunnelBinaryCallback>,
    pub on_close: TunnelCloseCallback,
}

/// Active multiplexed stream handle (terminal or preview WebSocket) from Hub to Node.
#[derive(Clone)]
pub struct TunnelStreamHandle {
    send_text_fn: Arc<dyn Fn(String) + Send + Sync>,
    send_binary_fn: Option<Arc<dyn Fn(Vec<u8>) + Send + Sync>>,
    close_fn: Arc<dyn Fn(Option<u16>, Option<String>) + Send + Sync>,
}

impl TunnelStreamHandle {
    pub fn new(
        send_text_fn: Arc<dyn Fn(String) + Send + Sync>,
        send_binary_fn: Option<Arc<dyn Fn(Vec<u8>) + Send + Sync>>,
        close_fn: Arc<dyn Fn(Option<u16>, Option<String>) + Send + Sync>,
    ) -> Self {
        Self {
            send_text_fn,
            send_binary_fn,
            close_fn,
        }
    }

    pub fn send(&self, text: impl Into<String>) {
        (self.send_text_fn)(text.into());
    }

    pub fn send_binary(&self, bytes: impl Into<Vec<u8>>) {
        if let Some(cb) = &self.send_binary_fn {
            cb(bytes.into());
        }
    }

    pub fn close(&self, code: Option<u16>, reason: Option<String>) {
        (self.close_fn)(code, reason);
    }
}

#[derive(Debug, Clone, Default)]
pub struct ProxyHttpOptions {
    pub timeout_ms: Option<u64>,
    pub is_local: bool,
    pub strip_node_header: bool,
    pub strip_project_header: bool,
}

#[derive(Debug, Clone)]
pub struct ProxyPreviewHttpOptions {
    pub timeout_ms: Option<u64>,
    pub task_id: Option<String>,
    pub strip_authorization: bool,
}

impl Default for ProxyPreviewHttpOptions {
    fn default() -> Self {
        Self {
            timeout_ms: None,
            task_id: None,
            strip_authorization: true,
        }
    }
}

pub type NodeEventCallback = Arc<dyn Fn(&str, Value) + Send + Sync>;
pub type NodeStateChangeCallback = Arc<dyn Fn(&str, bool) + Send + Sync>;
pub type NodeTerminalDisabledCallback = Arc<dyn Fn(&str) + Send + Sync>;
pub type NodeWarningCallback = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Clone)]
pub struct NodeTunnelServerOptions {
    pub hub_dir: Option<PathBuf>,
    pub hub_version: String,
    pub local_runtime_id: Option<String>,
    pub capabilities: Option<Vec<String>>,
    pub heartbeat_ms: Option<u64>,
    pub heartbeat_timeout_ms: Option<u64>,
    pub default_http_timeout_ms: Option<u64>,
    pub on_node_event: Option<NodeEventCallback>,
    pub on_node_state_change: Option<NodeStateChangeCallback>,
    pub on_node_terminal_disabled: Option<NodeTerminalDisabledCallback>,
    pub on_warning: Option<NodeWarningCallback>,
}

impl NodeTunnelServerOptions {
    pub fn new(hub_version: impl Into<String>) -> Self {
        Self {
            hub_dir: None,
            hub_version: hub_version.into(),
            local_runtime_id: None,
            capabilities: None,
            heartbeat_ms: None,
            heartbeat_timeout_ms: None,
            default_http_timeout_ms: None,
            on_node_event: None,
            on_node_state_change: None,
            on_node_terminal_disabled: None,
            on_warning: None,
        }
    }
}

struct PendingHttpRequest {
    head_tx: Option<oneshot::Sender<MangosteenResult<TunnelHttpResponse>>>,
    head_resolved: bool,
    upload_aborted: Arc<AtomicBool>,
    body_tx: Option<mpsc::Sender<MangosteenResult<Vec<u8>>>>,
    cancel_watcher_abort: Option<AbortHandle>,
    timer_abort: Option<AbortHandle>,
    timeout_ms: u64,
    preserve_set_cookie: bool,
}

struct ConnectedNodeSession {
    conn_id: u64,
    node_id: String,
    name: String,
    token_hash: String,
    out_tx: mpsc::UnboundedSender<TunnelOutgoingMessage>,
    connected_at: i64,
    last_pong_at: i64,
    handshaked: bool,
    meta: StoredNodeMeta,
    snapshot: NodeRuntimeSnapshot,
    cached_projects_sig: String,
    pending_http: HashMap<String, PendingHttpRequest>,
    streams: HashMap<String, TunnelStreamCallbacks>,
}

struct ServerInner {
    hub_dir: PathBuf,
    hub_version: String,
    local_runtime_id: Option<String>,
    capabilities: Option<Vec<String>>,
    heartbeat_ms: u64,
    heartbeat_timeout_ms: u64,
    default_http_timeout_ms: u64,
    on_node_event: Option<NodeEventCallback>,
    on_node_state_change: Option<NodeStateChangeCallback>,
    on_node_terminal_disabled: Option<NodeTerminalDisabledCallback>,
    on_warning: Option<NodeWarningCallback>,
    next_conn_id: AtomicU64,
    stopped: AtomicBool,
    state: Mutex<ServerState>,
}

struct ServerState {
    sessions: HashMap<String, ConnectedNodeSession>,
    elicitation_owner: HashMap<String, String>,
    heartbeat_abort: Option<AbortHandle>,
    registry_watcher: Option<RecommendedWatcher>,
}

struct CleanedSessionActions {
    node_id: String,
    node_name: String,
    handshaked: bool,
    emit_offline: bool,
    close_code: u16,
    close_reason: String,
    pending_heads: Vec<oneshot::Sender<MangosteenResult<TunnelHttpResponse>>>,
    pending_bodies: Vec<mpsc::Sender<MangosteenResult<Vec<u8>>>>,
    streams: Vec<TunnelStreamCallbacks>,
    out_tx: mpsc::UnboundedSender<TunnelOutgoingMessage>,
}

pub struct NodeTunnelServer {
    inner: Arc<ServerInner>,
}

impl NodeTunnelServer {
    pub fn new(options: NodeTunnelServerOptions) -> Arc<Self> {
        let hub_dir = options.hub_dir.unwrap_or_else(resolve_hub_dir);
        let heartbeat_ms = options.heartbeat_ms.unwrap_or(DEFAULT_HEARTBEAT_MS).max(10);
        let heartbeat_timeout_ms = options
            .heartbeat_timeout_ms
            .unwrap_or(DEFAULT_HEARTBEAT_TIMEOUT_MS);
        let default_http_timeout_ms = options
            .default_http_timeout_ms
            .unwrap_or(DEFAULT_HTTP_TIMEOUT_MS);

        let inner = Arc::new(ServerInner {
            hub_dir,
            hub_version: options.hub_version,
            local_runtime_id: normalize_optional_runtime_id(options.local_runtime_id.as_deref()),
            capabilities: normalize_optional_capabilities(options.capabilities.as_deref()),
            heartbeat_ms,
            heartbeat_timeout_ms,
            default_http_timeout_ms,
            on_node_event: options.on_node_event,
            on_node_state_change: options.on_node_state_change,
            on_node_terminal_disabled: options.on_node_terminal_disabled,
            on_warning: options.on_warning,
            next_conn_id: AtomicU64::new(1),
            stopped: AtomicBool::new(false),
            state: Mutex::new(ServerState {
                sessions: HashMap::new(),
                elicitation_owner: HashMap::new(),
                heartbeat_abort: None,
                registry_watcher: None,
            }),
        });

        let server = Arc::new(Self { inner });
        server.start_background_tasks();
        server
    }

    fn start_background_tasks(self: &Arc<Self>) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let weak = Arc::downgrade(self);
            let heartbeat_ms = self.inner.heartbeat_ms;
            let hb_task = handle.spawn(async move {
                let mut interval = tokio::time::interval(Duration::from_millis(heartbeat_ms));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                // First tick fires immediately in tokio::time::interval; consume it so the
                // first real heartbeat runs after `heartbeat_ms`.
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let Some(srv) = weak.upgrade() else {
                        break;
                    };
                    if srv.inner.stopped.load(Ordering::SeqCst) {
                        break;
                    }
                    srv.tick_heartbeat();
                }
            });
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.heartbeat_abort = Some(hb_task.abort_handle());
            drop(st);

            self.start_registry_watcher(handle);
        }
    }

    fn start_registry_watcher(self: &Arc<Self>, rt_handle: tokio::runtime::Handle) {
        let _ = create_dir_all_with_mode(&self.inner.hub_dir, 0o700);
        let weak = Arc::downgrade(self);
        let debounce_gen = Arc::new(AtomicU64::new(0));
        let watcher_result =
            notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
                let Ok(event) = res else {
                    return;
                };
                let touches_nodes = event.paths.is_empty()
                    || event.paths.iter().any(|p| {
                        p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|name| name.contains("nodes.json"))
                    });
                if !touches_nodes {
                    return;
                }
                let seq = debounce_gen.fetch_add(1, Ordering::SeqCst) + 1;
                let gen_clone = Arc::clone(&debounce_gen);
                let weak_srv = weak.clone();
                rt_handle.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    if gen_clone.load(Ordering::SeqCst) != seq {
                        return;
                    }
                    if let Some(srv) = weak_srv.upgrade()
                        && !srv.inner.stopped.load(Ordering::SeqCst)
                    {
                        srv.revalidate_sessions_against_registry();
                    }
                });
            });

        if let Ok(mut watcher) = watcher_result
            && watcher
                .watch(&self.inner.hub_dir, RecursiveMode::NonRecursive)
                .is_ok()
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.registry_watcher = Some(watcher);
        }
    }

    /// Disconnects any live session whose node record was removed or whose token hash changed on disk.
    pub fn revalidate_sessions_against_registry(&self) {
        let live_sessions: Vec<(String, String)> = {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.sessions.is_empty() {
                return;
            }
            st.sessions
                .values()
                .map(|s| (s.node_id.clone(), s.token_hash.clone()))
                .collect()
        };

        let Ok(records) = list_registered_nodes(Some(&self.inner.hub_dir)) else {
            return;
        };
        let registered: HashMap<String, String> =
            records.into_iter().map(|r| (r.id, r.token_hash)).collect();

        for (node_id, token_hash) in live_sessions {
            match registered.get(&node_id) {
                Some(current_hash) if current_hash == &token_hash => {}
                Some(_) => self.disconnect_node(&node_id, Some("token rotated")),
                None => self.disconnect_node(&node_id, Some("node removed")),
            }
        }
    }

    /// Authenticates an incoming `/ws/node` upgrade request using `X-Mangosteen-Node-Id`
    /// and `Authorization: Bearer <token>`.
    pub fn authenticate_upgrade<'a>(
        &self,
        headers: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Option<AuthenticatedNodeUpgrade> {
        let mut node_id = String::new();
        let mut auth = String::new();
        for (k, v) in headers {
            if k.eq_ignore_ascii_case("x-mangosteen-node-id") {
                node_id = v.trim().to_string();
            } else if k.eq_ignore_ascii_case("authorization") {
                auth = v.to_string();
            }
        }
        if node_id.is_empty() || auth.len() < 7 || !auth[..7].eq_ignore_ascii_case("bearer ") {
            return None;
        }
        let token = auth[7..].trim();
        let record = verify_registered_node_token(&node_id, token, Some(&self.inner.hub_dir))?;
        Some(AuthenticatedNodeUpgrade {
            node_id: record.id,
            name: record.name,
            token_hash: record.token_hash,
        })
    }

    /// Registers a newly accepted WebSocket connection for an authenticated node.
    /// Returns `(conn_id, outgoing_rx)` where `conn_id` uniquely identifies this socket
    /// for subsequent `handle_message` / `handle_close` calls.
    pub fn handle_open(
        &self,
        node_id: &str,
        name: &str,
        token_hash: Option<&str>,
    ) -> (u64, mpsc::UnboundedReceiver<TunnelOutgoingMessage>) {
        let resolved_hash = token_hash
            .map(ToString::to_string)
            .or_else(|| {
                get_registered_node(node_id, Some(&self.inner.hub_dir))
                    .ok()
                    .flatten()
                    .map(|r| r.token_hash)
            })
            .unwrap_or_default();

        let conn_id = self.inner.next_conn_id.fetch_add(1, Ordering::SeqCst);
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let now = now_millis();

        let replaced_actions = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let replaced = st.sessions.remove(node_id).map(|prev| {
                Self::extract_cleanup_actions(
                    &mut st.elicitation_owner,
                    prev,
                    Some(4001),
                    Some("replaced by new connection"),
                    false,
                )
            });

            st.sessions.insert(
                node_id.to_string(),
                ConnectedNodeSession {
                    conn_id,
                    node_id: node_id.to_string(),
                    name: name.to_string(),
                    token_hash: resolved_hash,
                    out_tx,
                    connected_at: now,
                    last_pong_at: now,
                    handshaked: false,
                    meta: StoredNodeMeta::default(),
                    snapshot: NodeRuntimeSnapshot::default(),
                    cached_projects_sig: String::new(),
                    pending_http: HashMap::new(),
                    streams: HashMap::new(),
                },
            );
            replaced
        };

        if let Some(actions) = replaced_actions {
            let _ = actions.out_tx.send(TunnelOutgoingMessage::Close {
                code: 4001,
                reason: "replaced".to_string(),
            });
            self.finish_cleanup_actions(actions);
        }

        (conn_id, out_rx)
    }

    /// Processes a raw text or UTF-8 binary frame from an open node connection.
    pub fn handle_message(self: &Arc<Self>, conn_id: u64, node_id: &str, raw: &str) {
        let Ok(frame) = serde_json::from_str::<NodeToHubFrame>(raw) else {
            return;
        };
        self.handle_parsed_frame(conn_id, node_id, frame);
    }

    pub fn handle_message_bytes(self: &Arc<Self>, conn_id: u64, node_id: &str, raw: &[u8]) {
        let Ok(text) = std::str::from_utf8(raw) else {
            return;
        };
        self.handle_message(conn_id, node_id, text);
    }

    fn handle_parsed_frame(self: &Arc<Self>, conn_id: u64, node_id: &str, frame: NodeToHubFrame) {
        let now = now_millis();

        match frame {
            NodeToHubFrame::Hello {
                protocol_version,
                node_id: _reported_node_id,
                runtime_id,
                capabilities,
                version,
                commit,
                platform,
                arch,
                hostname,
                snapshot,
            } => {
                let proto_version = protocol_version.unwrap_or(RUNTIME_PROTOCOL_VERSION);
                if proto_version != NODE_PROTOCOL_VERSION {
                    let cleanup = {
                        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                        let matches = st
                            .sessions
                            .get(node_id)
                            .is_some_and(|s| s.conn_id == conn_id);
                        if !matches {
                            return;
                        }
                        st.sessions.remove(node_id).map(|session| {
                            Self::extract_cleanup_actions(
                                &mut st.elicitation_owner,
                                session,
                                Some(4026),
                                Some("protocol_mismatch"),
                                true,
                            )
                        })
                    };
                    if let Some(actions) = cleanup {
                        let _ = actions.out_tx.send(TunnelOutgoingMessage::Close {
                            code: 4026,
                            reason: format!("protocol_mismatch:{NODE_PROTOCOL_VERSION}"),
                        });
                        self.finish_cleanup_actions(actions);
                    }
                    return;
                }

                let reported_runtime_id = normalize_optional_runtime_id(runtime_id.as_deref())
                    .or_else(|| normalize_optional_runtime_id(snapshot.runtime_id.as_deref()));
                let reported_capabilities =
                    normalize_optional_capabilities(capabilities.as_deref()).or_else(|| {
                        normalize_optional_capabilities(snapshot.capabilities.as_deref())
                    });

                let (node_name, out_tx, snap_effects) = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id {
                        return;
                    }
                    session.last_pong_at = now;
                    session.handshaked = true;
                    session.meta = StoredNodeMeta {
                        platform: Some(platform),
                        arch: Some(arch),
                        hostname: Some(hostname),
                        version: Some(version),
                        commit: commit
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string),
                        runtime_id: reported_runtime_id.clone(),
                        protocol_version: protocol_version.map(|_| proto_version),
                        capabilities: reported_capabilities,
                    };
                    let node_name = session.name.clone();
                    let out_tx = session.out_tx.clone();
                    let effects = Self::apply_snapshot_locked(&mut st, node_id, snapshot, true);
                    (node_name, out_tx, effects)
                };

                if let Some(rid) = &reported_runtime_id {
                    self.warn_if_duplicate_runtime_id(node_id, rid);
                }
                self.run_snapshot_effects(node_id, snap_effects);

                let ack = HubToNodeFrame::HelloAck {
                    protocol_version: NODE_PROTOCOL_VERSION,
                    hub_version: self.inner.hub_version.clone(),
                    hub_runtime_id: self.inner.local_runtime_id.clone(),
                    capabilities: self.inner.capabilities.clone(),
                    node_id: node_id.to_string(),
                    node_name: node_name.clone(),
                    heartbeat_ms: self.inner.heartbeat_ms,
                };
                Self::send_frame_on(&out_tx, &ack);

                if let Some(cb) = &self.inner.on_node_state_change {
                    cb(node_id, true);
                }
                if let Some(cb) = &self.inner.on_node_event {
                    cb(
                        node_id,
                        json!({
                            "type": "hub.updated",
                            "reason": "node.online",
                            "nodeId": node_id,
                            "nodeName": node_name,
                            "at": now_millis(),
                        }),
                    );
                }
            }

            NodeToHubFrame::Snapshot { snapshot } => {
                let (node_name, effects) = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id || !session.handshaked {
                        return;
                    }
                    session.last_pong_at = now;
                    let node_name = session.name.clone();
                    let effects = Self::apply_snapshot_locked(&mut st, node_id, snapshot, false);
                    (node_name, effects)
                };

                self.run_snapshot_effects(node_id, effects);

                if let Some(cb) = &self.inner.on_node_event {
                    cb(
                        node_id,
                        json!({
                            "type": "hub.updated",
                            "reason": "node.snapshot",
                            "nodeId": node_id,
                            "nodeName": node_name,
                            "at": now_millis(),
                        }),
                    );
                }
            }

            NodeToHubFrame::Event { event } => {
                if !event.is_object() {
                    return;
                }
                let scoped = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id || !session.handshaked {
                        return;
                    }
                    session.last_pong_at = now;
                    let node_name = session.name.clone();
                    let scoped = scope_event_for_node(node_id, &node_name, &event);
                    let event_type = scoped.get("type").and_then(Value::as_str).unwrap_or("");

                    if event_type == "elicitation.pending"
                        && let Some(raw_item_val) = event.get("item")
                        && let Ok(mut raw_item) =
                            serde_json::from_value::<PendingElicitationItem>(raw_item_val.clone())
                        && !raw_item.elicitation_id.is_empty()
                    {
                        let eid = raw_item.elicitation_id.clone();
                        let existing_online = st.elicitation_owner.get(&eid).is_some_and(|owner| {
                            owner == LOCAL_NODE_ID
                                || st.sessions.get(owner).is_some_and(|s| s.handshaked)
                        });
                        if !existing_online {
                            st.elicitation_owner
                                .insert(eid.clone(), node_id.to_string());
                        }
                        if raw_item.project_id.as_deref().unwrap_or("").is_empty()
                            && let Some(pid) = event
                                .get("projectId")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        {
                            raw_item.project_id = Some(pid.to_string());
                        }
                        if let Some(sess) = st.sessions.get_mut(node_id) {
                            sess.snapshot
                                .pending_elicitations
                                .retain(|e| e.elicitation_id != eid);
                            sess.snapshot.pending_elicitations.push(raw_item);
                        }
                    } else if event_type == "elicitation.resolved"
                        && let Some(eid) = scoped.get("elicitationId").and_then(Value::as_str)
                    {
                        st.elicitation_owner.remove(eid);
                        if let Some(sess) = st.sessions.get_mut(node_id) {
                            sess.snapshot
                                .pending_elicitations
                                .retain(|e| e.elicitation_id != eid);
                        }
                    } else if event_type == "run.started"
                        && let Some(raw_run_val) = event.get("run")
                        && let Ok(mut raw_run) =
                            serde_json::from_value::<NodeLiveRunSnapshot>(raw_run_val.clone())
                        && !raw_run.id.is_empty()
                    {
                        if raw_run.project_id.as_deref().unwrap_or("").is_empty()
                            && let Some(pid) = event
                                .get("projectId")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        {
                            raw_run.project_id = Some(pid.to_string());
                        }
                        if let Some(sess) = st.sessions.get_mut(node_id) {
                            sess.snapshot.active_runs.retain(|r| r.id != raw_run.id);
                            sess.snapshot.active_runs.push(raw_run);
                        }
                    } else if event_type == "run.ended"
                        && let Some(ended_id) = event
                            .get("run")
                            .and_then(|r| r.get("id"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        && let Some(sess) = st.sessions.get_mut(node_id)
                    {
                        sess.snapshot.active_runs.retain(|r| r.id != ended_id);
                    }

                    scoped
                };

                if let Some(cb) = &self.inner.on_node_event {
                    cb(node_id, scoped);
                }
            }

            NodeToHubFrame::Pong { at: _ } => {
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(session) = st.sessions.get_mut(node_id)
                    && session.conn_id == conn_id
                {
                    session.last_pong_at = now;
                }
            }

            NodeToHubFrame::HttpResHead {
                req_id,
                status,
                headers,
            } => {
                let resolved: Option<(
                    oneshot::Sender<MangosteenResult<TunnelHttpResponse>>,
                    TunnelHttpResponse,
                )> = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id {
                        return;
                    }
                    session.last_pong_at = now;
                    let Some(pending) = session.pending_http.get_mut(&req_id) else {
                        return;
                    };
                    if pending.head_resolved {
                        return;
                    }
                    pending.upload_aborted.store(true, Ordering::SeqCst);
                    let timeout_ms = pending.timeout_ms;
                    if let Some(handle) = pending.timer_abort.take() {
                        handle.abort();
                    }
                    pending.timer_abort =
                        self.spawn_http_timeout(node_id, conn_id, &req_id, timeout_ms, "响应超时");

                    let stripped = if pending.preserve_set_cookie {
                        PREVIEW_HOP_BY_HOP_RESPONSE_HEADERS
                    } else {
                        HOP_BY_HOP_RESPONSE_HEADERS
                    };
                    let mut filtered_headers = Vec::with_capacity(headers.len());
                    for (k, v) in headers {
                        if is_in_header_set(&k, stripped) {
                            continue;
                        }
                        if pending.preserve_set_cookie
                            && k.eq_ignore_ascii_case("set-cookie")
                            && is_hub_session_set_cookie(&v)
                        {
                            continue;
                        }
                        filtered_headers.push((k, v));
                    }

                    pending.head_resolved = true;
                    let head_tx = pending.head_tx.take();
                    if NULL_BODY_STATUSES.contains(&status) {
                        pending.body_tx = None;
                        head_tx.map(|tx| {
                            (
                                tx,
                                TunnelHttpResponse {
                                    status,
                                    headers: filtered_headers,
                                    body: TunnelHttpBody::Empty,
                                },
                            )
                        })
                    } else {
                        let (body_tx, body_rx) = mpsc::channel(RESPONSE_STREAM_CHANNEL_CAPACITY);
                        pending.body_tx = Some(body_tx.clone());
                        pending.cancel_watcher_abort =
                            self.spawn_body_cancel_watcher(node_id, conn_id, &req_id, body_tx);
                        head_tx.map(|tx| {
                            (
                                tx,
                                TunnelHttpResponse {
                                    status,
                                    headers: filtered_headers,
                                    body: TunnelHttpBody::Stream(body_rx),
                                },
                            )
                        })
                    }
                };

                if let Some((head_tx, response)) = resolved {
                    let _ = head_tx.send(Ok(response));
                }
            }

            NodeToHubFrame::HttpResChunk {
                req_id,
                data_base64,
            } => {
                let Ok(bytes) = BASE64_STANDARD.decode(data_base64.as_bytes()) else {
                    return;
                };
                let body_tx = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id {
                        return;
                    }
                    session.last_pong_at = now;
                    let Some(pending) = session.pending_http.get_mut(&req_id) else {
                        return;
                    };
                    let Some(tx) = pending.body_tx.clone() else {
                        return;
                    };
                    let timeout_ms = pending.timeout_ms;
                    if let Some(handle) = pending.timer_abort.take() {
                        handle.abort();
                    }
                    pending.timer_abort =
                        self.spawn_http_timeout(node_id, conn_id, &req_id, timeout_ms, "响应超时");
                    tx
                };

                if let Err(err) = body_tx.try_send(Ok(bytes)) {
                    match err {
                        mpsc::error::TrySendError::Closed(_) => {
                            self.abort_pending_http(node_id, conn_id, &req_id);
                        }
                        mpsc::error::TrySendError::Full(_) => {
                            // Backpressure cap exceeded: abort cleanly instead of OOMing.
                            let _ = body_tx.try_send(Err(MangosteenError::new(
                                MangosteenErrorCode::NodeUnreachable,
                                "响应流背压缓冲区已满",
                            )));
                            self.abort_pending_http(node_id, conn_id, &req_id);
                        }
                    }
                }
            }

            NodeToHubFrame::HttpResEnd { req_id, error } => {
                let finished = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id {
                        return;
                    }
                    session.last_pong_at = now;
                    let node_name = session.name.clone();
                    session
                        .pending_http
                        .remove(&req_id)
                        .map(|pending| (node_name, pending))
                };

                if let Some((node_name, mut pending)) = finished {
                    pending.upload_aborted.store(true, Ordering::SeqCst);
                    if let Some(handle) = pending.timer_abort.take() {
                        handle.abort();
                    }
                    if let Some(handle) = pending.cancel_watcher_abort.take() {
                        handle.abort();
                    }
                    if !pending.head_resolved {
                        if let Some(head_tx) = pending.head_tx.take() {
                            let msg = error
                                .unwrap_or_else(|| format!("远端节点 {node_name} 返回了无效响应"));
                            let _ = head_tx.send(Err(MangosteenError::new(
                                MangosteenErrorCode::NodeUnreachable,
                                msg,
                            )));
                        }
                        return;
                    }
                    if let Some(body_tx) = pending.body_tx.take()
                        && let Some(err_msg) = error
                    {
                        let _ = body_tx.try_send(Err(MangosteenError::new(
                            MangosteenErrorCode::NodeUnreachable,
                            err_msg,
                        )));
                    }
                }
            }

            NodeToHubFrame::StreamOpened {
                stream_id,
                protocol,
            } => {
                let on_open = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id {
                        return;
                    }
                    session.last_pong_at = now;
                    session
                        .streams
                        .get(&stream_id)
                        .and_then(|h| h.on_open.clone())
                };
                if let Some(cb) = on_open {
                    cb(protocol);
                }
            }

            NodeToHubFrame::StreamData {
                stream_id,
                text,
                data_base64,
            } => {
                let handler = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id {
                        return;
                    }
                    session.last_pong_at = now;
                    session.streams.get(&stream_id).cloned()
                };
                let Some(handler) = handler else {
                    return;
                };
                if let Some(b64) = data_base64 {
                    if let Some(on_binary) = &handler.on_binary {
                        if let Ok(bytes) = BASE64_STANDARD.decode(b64.as_bytes()) {
                            on_binary(bytes);
                        }
                        return;
                    }
                    if let Some(t) = text {
                        (handler.on_message)(t);
                        return;
                    }
                    if let Ok(bytes) = BASE64_STANDARD.decode(b64.as_bytes()) {
                        (handler.on_message)(String::from_utf8_lossy(&bytes).into_owned());
                    }
                    return;
                }
                if let Some(t) = text {
                    (handler.on_message)(t);
                }
            }

            NodeToHubFrame::StreamClose {
                stream_id,
                code,
                reason,
            } => {
                let handler = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = st.sessions.get_mut(node_id) else {
                        return;
                    };
                    if session.conn_id != conn_id {
                        return;
                    }
                    session.last_pong_at = now;
                    session.streams.remove(&stream_id)
                };
                if let Some(handler) = handler {
                    (handler.on_close)(code, reason);
                }
            }
        }
    }

    pub fn handle_close(
        &self,
        conn_id: u64,
        node_id: &str,
        code: Option<u16>,
        reason: Option<&str>,
    ) {
        let actions = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let matches = st
                .sessions
                .get(node_id)
                .is_some_and(|s| s.conn_id == conn_id);
            if !matches {
                return;
            }
            st.sessions.remove(node_id).map(|session| {
                Self::extract_cleanup_actions(
                    &mut st.elicitation_owner,
                    session,
                    code,
                    reason,
                    true,
                )
            })
        };
        if let Some(actions) = actions {
            self.finish_cleanup_actions(actions);
        }
    }

    pub fn disconnect_node(&self, node_id: &str, reason: Option<&str>) {
        let reason_str = reason.unwrap_or("disconnected");
        let actions = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.sessions.remove(node_id).map(|session| {
                Self::extract_cleanup_actions(
                    &mut st.elicitation_owner,
                    session,
                    Some(4000),
                    Some(reason_str),
                    true,
                )
            })
        };
        if let Some(actions) = actions {
            let _ = actions.out_tx.send(TunnelOutgoingMessage::Close {
                code: 4000,
                reason: reason_str.to_string(),
            });
            self.finish_cleanup_actions(actions);
        }
    }

    /// Convenience async driver attaching a `tokio-tungstenite` server WebSocket stream
    /// directly to this `NodeTunnelServer`.
    pub async fn serve_tungstenite_stream<S>(
        self: &Arc<Self>,
        ws_stream: tokio_tungstenite::WebSocketStream<S>,
        auth: AuthenticatedNodeUpgrade,
    ) where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        let (conn_id, mut out_rx) =
            self.handle_open(&auth.node_id, &auth.name, Some(&auth.token_hash));
        let (mut ws_sink, mut ws_rx) = ws_stream.split();

        let writer = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                match msg {
                    TunnelOutgoingMessage::Text(text) => {
                        if ws_sink.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    TunnelOutgoingMessage::Close { code, reason } => {
                        let _ = ws_sink
                            .send(Message::Close(Some(CloseFrame {
                                code: CloseCode::from(code),
                                reason: reason.into(),
                            })))
                            .await;
                        let _ = ws_sink.close().await;
                        break;
                    }
                }
            }
        });

        let mut close_code: Option<u16> = None;
        let mut close_reason: Option<String> = None;

        while let Some(item) = ws_rx.next().await {
            match item {
                Ok(Message::Text(text)) => {
                    self.handle_message(conn_id, &auth.node_id, text.as_str());
                }
                Ok(Message::Binary(bytes)) => {
                    self.handle_message_bytes(conn_id, &auth.node_id, &bytes);
                }
                Ok(Message::Close(frame)) => {
                    if let Some(cf) = frame {
                        close_code = Some(cf.code.into());
                        close_reason = Some(cf.reason.to_string());
                    }
                    break;
                }
                Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => {}
                Err(_) => break,
            }
        }

        writer.abort();
        self.handle_close(conn_id, &auth.node_id, close_code, close_reason.as_deref());
    }

    pub fn is_node_online(&self, node_id: &str) -> bool {
        if node_id == LOCAL_NODE_ID {
            return true;
        }
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.sessions.get(node_id).is_some_and(|s| s.handshaked)
    }

    pub fn find_node_for_elicitation(&self, elicitation_id: &str) -> Option<String> {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mapped) = st.elicitation_owner.get(elicitation_id) {
            let online =
                mapped == LOCAL_NODE_ID || st.sessions.get(mapped).is_some_and(|s| s.handshaked);
            if online {
                return Some(mapped.clone());
            }
        }
        for session in st.sessions.values() {
            if !session.handshaked {
                continue;
            }
            if session
                .snapshot
                .pending_elicitations
                .iter()
                .any(|item| item.elicitation_id == elicitation_id)
            {
                return Some(session.node_id.clone());
            }
        }
        None
    }

    pub fn find_node_for_run(&self, run_id: &str) -> Option<String> {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        for session in st.sessions.values() {
            if !session.handshaked {
                continue;
            }
            if session.snapshot.active_runs.iter().any(|r| r.id == run_id) {
                return Some(session.node_id.clone());
            }
        }
        None
    }

    pub fn list_online_node_ids(&self) -> Vec<String> {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.sessions
            .values()
            .filter(|s| s.handshaked)
            .map(|s| s.node_id.clone())
            .collect()
    }

    pub fn list_node_summaries(
        &self,
        mut local_node: NodeSummary,
    ) -> MangosteenResult<Vec<NodeSummary>> {
        let registered = list_registered_nodes(Some(&self.inner.hub_dir))?;
        let resolved_local_runtime_id =
            normalize_optional_runtime_id(local_node.runtime_id.as_deref())
                .or_else(|| self.inner.local_runtime_id.clone());

        let mut runtime_id_counts: HashMap<String, usize> = HashMap::new();
        if let Some(ref rid) = resolved_local_runtime_id {
            runtime_id_counts.insert(rid.clone(), 1);
        }

        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_millis();

        struct RemoteEntry {
            summary: NodeSummary,
            runtime_id: Option<String>,
        }

        let mut remote_entries = Vec::with_capacity(registered.len());
        for rec in registered {
            let session = st.sessions.get(&rec.id);
            let online = session.is_some_and(|s| s.handshaked);
            let runtime_id = if online {
                session.and_then(|s| {
                    s.meta
                        .runtime_id
                        .clone()
                        .or_else(|| s.snapshot.runtime_id.clone())
                })
            } else {
                None
            }
            .or_else(|| rec.last_meta.as_ref().and_then(|m| m.runtime_id.clone()));

            let protocol_version = if online {
                session.and_then(|s| s.meta.protocol_version.or(s.snapshot.protocol_version))
            } else {
                None
            }
            .or_else(|| rec.last_meta.as_ref().and_then(|m| m.protocol_version));

            let capabilities = if online {
                session.and_then(|s| {
                    s.meta
                        .capabilities
                        .clone()
                        .or_else(|| s.snapshot.capabilities.clone())
                })
            } else {
                None
            }
            .or_else(|| rec.last_meta.as_ref().and_then(|m| m.capabilities.clone()));

            if let Some(ref rid) = runtime_id {
                *runtime_id_counts.entry(rid.clone()).or_insert(0) += 1;
            }

            let summary = NodeSummary {
                id: rec.id,
                name: rec.name,
                is_local: false,
                online,
                runtime_id: runtime_id.clone(),
                protocol_version,
                capabilities,
                duplicate_runtime_warning: None,
                platform: session
                    .and_then(|s| s.meta.platform.clone())
                    .or_else(|| rec.last_meta.as_ref().and_then(|m| m.platform.clone())),
                arch: session
                    .and_then(|s| s.meta.arch.clone())
                    .or_else(|| rec.last_meta.as_ref().and_then(|m| m.arch.clone())),
                version: session
                    .and_then(|s| s.meta.version.clone())
                    .or_else(|| rec.last_meta.as_ref().and_then(|m| m.version.clone())),
                commit: session
                    .and_then(|s| s.meta.commit.clone())
                    .or_else(|| rec.last_meta.as_ref().and_then(|m| m.commit.clone())),
                hostname: session
                    .and_then(|s| s.meta.hostname.clone())
                    .or_else(|| rec.last_meta.as_ref().and_then(|m| m.hostname.clone())),
                created_at: Some(rec.created_at),
                last_seen_at: if online { Some(now) } else { rec.last_seen_at },
                connected_at: if online {
                    session.map(|s| s.connected_at)
                } else {
                    None
                },
                project_count: if online {
                    session.map_or(0, |s| s.snapshot.projects.len())
                } else {
                    rec.cached_projects.as_ref().map_or(0, Vec::len)
                },
                harnesses: if online {
                    session.map_or_else(Vec::new, |s| s.snapshot.harnesses.clone())
                } else {
                    Vec::new()
                },
                active_cooldowns: if online {
                    session.map_or_else(Vec::new, |s| s.snapshot.active_cooldowns.clone())
                } else {
                    Vec::new()
                },
                pool_cooldowns: if online {
                    session.map_or_else(Default::default, |s| s.snapshot.pool_cooldowns.clone())
                } else {
                    Default::default()
                },
                model_visibility: if online {
                    session.and_then(|s| s.snapshot.model_visibility.clone())
                } else {
                    None
                },
                terminal: if online {
                    session.and_then(|s| s.snapshot.terminal.clone())
                } else {
                    None
                },
            };
            remote_entries.push(RemoteEntry {
                summary,
                runtime_id,
            });
        }
        drop(st);

        let local_dup = resolved_local_runtime_id
            .as_ref()
            .is_some_and(|rid| runtime_id_counts.get(rid).copied().unwrap_or(0) > 1);
        if resolved_local_runtime_id.is_some() {
            local_node.runtime_id = resolved_local_runtime_id;
        }
        if local_dup {
            local_node.duplicate_runtime_warning = Some(true);
        }

        let mut out = Vec::with_capacity(1 + remote_entries.len());
        out.push(local_node);
        for mut entry in remote_entries {
            let dup = entry
                .runtime_id
                .as_ref()
                .is_some_and(|rid| runtime_id_counts.get(rid).copied().unwrap_or(0) > 1);
            if dup {
                entry.summary.duplicate_runtime_warning = Some(true);
            }
            out.push(entry.summary);
        }
        Ok(out)
    }

    pub fn list_remote_projects(&self) -> MangosteenResult<Vec<AggregatedProjectSummary>> {
        let registered = list_registered_nodes(Some(&self.inner.hub_dir))?;
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        for rec in registered {
            let session = st.sessions.get(&rec.id);
            let online = session.is_some_and(|s| s.handshaked);
            let runtime_id = if online {
                session.and_then(|s| {
                    s.meta
                        .runtime_id
                        .clone()
                        .or_else(|| s.snapshot.runtime_id.clone())
                })
            } else {
                None
            }
            .or_else(|| rec.last_meta.as_ref().and_then(|m| m.runtime_id.clone()));

            if online && let Some(session) = session {
                for p in &session.snapshot.projects {
                    let mut proj = p.clone();
                    proj.id = format_scoped_project_id(&rec.id, &p.id);
                    out.push(AggregatedProjectSummary {
                        project: proj,
                        node_id: rec.id.clone(),
                        node_name: rec.name.clone(),
                        node_online: true,
                        runtime_id: runtime_id.clone(),
                    });
                }
            } else if let Some(cached) = rec.cached_projects {
                for p in cached {
                    out.push(AggregatedProjectSummary {
                        project: NodeProjectSnapshot {
                            id: format_scoped_project_id(&rec.id, &p.id),
                            name: p.name,
                            root: p.root,
                            pinned: p.pinned,
                            initialized: p.initialized,
                            is_git_repo: p.is_git_repo,
                            open_count: 0,
                            attention_count: 0,
                            running_count: 0,
                            open_tasks: None,
                        },
                        node_id: rec.id.clone(),
                        node_name: rec.name.clone(),
                        node_online: false,
                        runtime_id: runtime_id.clone(),
                    });
                }
            }
        }
        Ok(out)
    }

    pub fn list_remote_active_runs(&self) -> Vec<ScopedRemoteRun> {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        for session in st.sessions.values() {
            if !session.handshaked {
                continue;
            }
            for run in &session.snapshot.active_runs {
                let mut r = run.clone();
                r.project_id = r
                    .project_id
                    .as_deref()
                    .map(|pid| format_scoped_project_id(&session.node_id, pid));
                out.push(ScopedRemoteRun {
                    run: r,
                    node_id: session.node_id.clone(),
                    node_name: session.name.clone(),
                });
            }
        }
        out
    }

    pub fn list_remote_pending_elicitations(&self) -> Vec<ScopedRemoteElicitation> {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        for session in st.sessions.values() {
            if !session.handshaked {
                continue;
            }
            for item in &session.snapshot.pending_elicitations {
                let mut cloned = item.clone();
                cloned.project_id = cloned
                    .project_id
                    .as_deref()
                    .map(|pid| format_scoped_project_id(&session.node_id, pid));
                out.push(ScopedRemoteElicitation {
                    item: cloned,
                    node_id: session.node_id.clone(),
                    node_name: session.name.clone(),
                });
            }
        }
        out
    }

    pub fn get_node_display_name(&self, node_id: &str) -> String {
        if node_id == LOCAL_NODE_ID {
            return "本机".to_string();
        }
        {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(sess) = st.sessions.get(node_id) {
                return sess.name.clone();
            }
        }
        get_registered_node(node_id, Some(&self.inner.hub_dir))
            .ok()
            .flatten()
            .map(|r| r.name)
            .unwrap_or_else(|| node_id.to_string())
    }

    pub fn get_node_terminal_allowed(&self, node_id: &str) -> bool {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.sessions
            .get(node_id)
            .filter(|s| s.handshaked)
            .and_then(|s| s.snapshot.terminal.as_ref())
            .and_then(|t| t.allow_remote)
            == Some(true)
    }

    pub fn set_node_terminal_allowed(&self, node_id: &str, allow_remote: bool) {
        let existed = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(session) = st.sessions.get_mut(node_id) {
                let mut term = session.snapshot.terminal.clone().unwrap_or_default();
                term.allow_remote = Some(allow_remote);
                session.snapshot.terminal = Some(term);
                true
            } else {
                false
            }
        };
        if existed
            && !allow_remote
            && let Some(cb) = &self.inner.on_node_terminal_disabled
        {
            cb(node_id);
        }
    }

    pub async fn proxy_http(
        self: &Arc<Self>,
        node_id: &str,
        req: TunnelHttpRequest,
        target_path: &str,
        options: ProxyHttpOptions,
    ) -> MangosteenResult<TunnelHttpResponse> {
        let method = req.method.to_ascii_uppercase();
        let has_body = method != "GET" && method != "HEAD" && !req.body.is_empty();
        let timeout_ms = options
            .timeout_ms
            .unwrap_or(self.inner.default_http_timeout_ms);

        let mut headers = Vec::with_capacity(req.headers.len());
        for (k, v) in req.headers {
            if is_in_header_set(&k, HOP_BY_HOP_REQUEST_HEADERS) {
                continue;
            }
            if options.strip_node_header && k.eq_ignore_ascii_case("x-mangosteen-node") {
                continue;
            }
            if options.strip_project_header && k.eq_ignore_ascii_case("x-mangosteen-project") {
                continue;
            }
            headers.push((k, v));
        }

        let req_id = Uuid::new_v4().to_string();
        let upload_aborted = Arc::new(AtomicBool::new(false));
        let (head_tx, head_rx) = oneshot::channel();

        let (conn_id, out_tx) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(session) = st.sessions.get_mut(node_id) else {
                drop(st);
                let display_name = self.get_node_display_name(node_id);
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    format!("设备节点「{display_name}」当前离线"),
                ));
            };
            if !session.handshaked {
                let display_name = session.name.clone();
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    format!("设备节点「{display_name}」当前离线"),
                ));
            }
            let conn_id = session.conn_id;
            let timer_abort =
                self.spawn_http_timeout(node_id, conn_id, &req_id, timeout_ms, "请求超时");
            session.pending_http.insert(
                req_id.clone(),
                PendingHttpRequest {
                    head_tx: Some(head_tx),
                    head_resolved: false,
                    upload_aborted: Arc::clone(&upload_aborted),
                    body_tx: None,
                    cancel_watcher_abort: None,
                    timer_abort,
                    timeout_ms,
                    preserve_set_cookie: false,
                },
            );
            (conn_id, session.out_tx.clone())
        };

        Self::send_frame_on(
            &out_tx,
            &HubToNodeFrame::HttpReq {
                req_id: req_id.clone(),
                method,
                path: target_path.to_string(),
                headers,
                has_body,
                is_local: Some(options.is_local),
            },
        );

        if has_body {
            self.spawn_body_pump(
                node_id.to_string(),
                conn_id,
                req_id.clone(),
                upload_aborted,
                out_tx,
                req.body,
            );
        }

        head_rx.await.map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                format!(
                    "设备节点「{}」已断开连接",
                    self.get_node_display_name(node_id)
                ),
            )
        })?
    }

    pub async fn request_json<T: serde::de::DeserializeOwned>(
        self: &Arc<Self>,
        node_id: &str,
        method: &str,
        target_path: &str,
        body: Option<&Value>,
        timeout_ms: Option<u64>,
    ) -> MangosteenResult<T> {
        let mut req = TunnelHttpRequest::new(method, target_path);
        if let Some(payload) = body {
            let bytes = serde_json::to_vec(payload).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("序列化请求体失败: {err}"),
                )
            })?;
            req = req
                .with_header("content-type", "application/json")
                .with_bytes_body(bytes);
        }
        let res = self
            .proxy_http(
                node_id,
                req,
                target_path,
                ProxyHttpOptions {
                    timeout_ms,
                    ..Default::default()
                },
            )
            .await?;
        let status = res.status;
        let is_ok = res.is_ok();
        let text = res.text().await?;
        let parsed: Option<Value> = if text.is_empty() {
            None
        } else {
            serde_json::from_str(&text).ok()
        };
        if !is_ok {
            let err_obj = parsed.as_ref().and_then(|v| v.get("error"));
            let code = err_obj
                .and_then(|e| e.get("code"))
                .and_then(|c| serde_json::from_value::<MangosteenErrorCode>(c.clone()).ok())
                .unwrap_or(MangosteenErrorCode::ExecutionFailed);
            let message = err_obj
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("远端节点 HTTP {status}"));
            let details = err_obj
                .and_then(|e| e.get("details"))
                .and_then(Value::as_object)
                .cloned();
            return Err(match details {
                Some(d) => MangosteenError::with_details(code, message, d),
                None => MangosteenError::new(code, message),
            });
        }
        let value = parsed.unwrap_or(Value::Null);
        serde_json::from_value(value).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("解析远端节点 JSON 响应失败: {err}"),
            )
        })
    }

    pub async fn proxy_preview_http(
        self: &Arc<Self>,
        node_id: &str,
        port: u16,
        req: TunnelHttpRequest,
        target_path: &str,
        options: ProxyPreviewHttpOptions,
    ) -> MangosteenResult<TunnelHttpResponse> {
        let method = req.method.to_ascii_uppercase();
        let has_body = method != "GET" && method != "HEAD" && !req.body.is_empty();
        let timeout_ms = options
            .timeout_ms
            .unwrap_or(self.inner.default_http_timeout_ms);

        let mut headers = Vec::with_capacity(req.headers.len());
        for (k, v) in req.headers {
            if is_in_header_set(&k, PREVIEW_HOP_BY_HOP_REQUEST_HEADERS) {
                continue;
            }
            if k.eq_ignore_ascii_case("authorization") && options.strip_authorization {
                continue;
            }
            if k.eq_ignore_ascii_case("cookie") {
                if let Some(sanitized) = strip_hub_session_cookie_header(&v) {
                    headers.push((k, sanitized));
                }
                continue;
            }
            headers.push((k, v));
        }

        let req_id = Uuid::new_v4().to_string();
        let upload_aborted = Arc::new(AtomicBool::new(false));
        let (head_tx, head_rx) = oneshot::channel();

        let (conn_id, out_tx) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(session) = st.sessions.get_mut(node_id) else {
                drop(st);
                let display_name = self.get_node_display_name(node_id);
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    format!("设备节点「{display_name}」当前离线"),
                ));
            };
            if !session.handshaked {
                let display_name = session.name.clone();
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    format!("设备节点「{display_name}」当前离线"),
                ));
            }
            let conn_id = session.conn_id;
            let timer_abort =
                self.spawn_http_timeout(node_id, conn_id, &req_id, timeout_ms, "预览响应超时");
            session.pending_http.insert(
                req_id.clone(),
                PendingHttpRequest {
                    head_tx: Some(head_tx),
                    head_resolved: false,
                    upload_aborted: Arc::clone(&upload_aborted),
                    body_tx: None,
                    cancel_watcher_abort: None,
                    timer_abort,
                    timeout_ms,
                    preserve_set_cookie: true,
                },
            );
            (conn_id, session.out_tx.clone())
        };

        Self::send_frame_on(
            &out_tx,
            &HubToNodeFrame::PreviewHttpReq {
                req_id: req_id.clone(),
                port,
                task_id: options.task_id,
                method,
                path: target_path.to_string(),
                headers,
                has_body,
            },
        );

        if has_body {
            self.spawn_body_pump(
                node_id.to_string(),
                conn_id,
                req_id.clone(),
                upload_aborted,
                out_tx,
                req.body,
            );
        }

        head_rx.await.map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                format!(
                    "设备节点「{}」已断开连接",
                    self.get_node_display_name(node_id)
                ),
            )
        })?
    }

    pub fn open_preview_ws_stream(
        self: &Arc<Self>,
        node_id: &str,
        port: u16,
        target_path: &str,
        protocols: Option<Vec<String>>,
        callbacks: TunnelStreamCallbacks,
        task_id: Option<String>,
    ) -> MangosteenResult<TunnelStreamHandle> {
        let stream_id = Uuid::new_v4().to_string();
        let (conn_id, out_tx) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(session) = st.sessions.get_mut(node_id) else {
                drop(st);
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    format!(
                        "设备节点「{}」当前离线",
                        self.get_node_display_name(node_id)
                    ),
                ));
            };
            if !session.handshaked {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    format!("设备节点「{}」当前离线", session.name),
                ));
            }
            session.streams.insert(stream_id.clone(), callbacks);
            (session.conn_id, session.out_tx.clone())
        };

        let non_empty_protocols = protocols.filter(|p| !p.is_empty());
        Self::send_frame_on(
            &out_tx,
            &HubToNodeFrame::StreamOpen {
                stream_id: stream_id.clone(),
                payload: StreamOpenPayload::PreviewWs {
                    port,
                    task_id,
                    path: target_path.to_string(),
                    protocols: non_empty_protocols,
                },
            },
        );

        Ok(self.make_stream_handle(node_id.to_string(), conn_id, stream_id, true))
    }

    pub fn open_terminal_stream(
        self: &Arc<Self>,
        node_id: &str,
        term_id: &str,
        cursor: Option<i64>,
        callbacks: TunnelStreamCallbacks,
    ) -> MangosteenResult<TunnelStreamHandle> {
        let stream_id = Uuid::new_v4().to_string();
        let (conn_id, out_tx) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(session) = st.sessions.get_mut(node_id) else {
                drop(st);
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    format!(
                        "设备节点「{}」当前离线",
                        self.get_node_display_name(node_id)
                    ),
                ));
            };
            if !session.handshaked {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    format!("设备节点「{}」当前离线", session.name),
                ));
            }
            session.streams.insert(stream_id.clone(), callbacks);
            (session.conn_id, session.out_tx.clone())
        };

        Self::send_frame_on(
            &out_tx,
            &HubToNodeFrame::StreamOpen {
                stream_id: stream_id.clone(),
                payload: StreamOpenPayload::Terminal {
                    term_id: term_id.to_string(),
                    cursor,
                },
            },
        );

        Ok(self.make_stream_handle(node_id.to_string(), conn_id, stream_id, false))
    }

    pub fn stop(&self) {
        self.inner.stopped.store(true, Ordering::SeqCst);
        let actions_list = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hb) = st.heartbeat_abort.take() {
                hb.abort();
            }
            st.registry_watcher = None;
            let drained: Vec<ConnectedNodeSession> = st.sessions.drain().map(|(_, s)| s).collect();
            let mut list = Vec::with_capacity(drained.len());
            for session in drained {
                list.push(Self::extract_cleanup_actions(
                    &mut st.elicitation_owner,
                    session,
                    Some(1001),
                    Some("hub stopping"),
                    false,
                ));
            }
            list
        };
        for actions in actions_list {
            let _ = actions.out_tx.send(TunnelOutgoingMessage::Close {
                code: 1001,
                reason: "hub stopping".to_string(),
            });
            self.finish_cleanup_actions(actions);
        }
    }

    fn make_stream_handle(
        self: &Arc<Self>,
        node_id: String,
        conn_id: u64,
        stream_id: String,
        allow_binary: bool,
    ) -> TunnelStreamHandle {
        let srv_text = Arc::clone(self);
        let nid_text = node_id.clone();
        let sid_text = stream_id.clone();
        let send_text_fn: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |text| {
            let out_tx = {
                let st = srv_text
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                st.sessions
                    .get(&nid_text)
                    .filter(|s| s.conn_id == conn_id && s.streams.contains_key(&sid_text))
                    .map(|s| s.out_tx.clone())
            };
            if let Some(tx) = out_tx {
                Self::send_frame_on(
                    &tx,
                    &HubToNodeFrame::StreamData {
                        stream_id: sid_text.clone(),
                        text: Some(text),
                        data_base64: None,
                    },
                );
            }
        });

        let send_binary_fn = if allow_binary {
            let srv_bin = Arc::clone(self);
            let nid_bin = node_id.clone();
            let sid_bin = stream_id.clone();
            Some(Arc::new(move |bytes: Vec<u8>| {
                let out_tx = {
                    let st = srv_bin
                        .inner
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    st.sessions
                        .get(&nid_bin)
                        .filter(|s| s.conn_id == conn_id && s.streams.contains_key(&sid_bin))
                        .map(|s| s.out_tx.clone())
                };
                if let Some(tx) = out_tx {
                    Self::send_frame_on(
                        &tx,
                        &HubToNodeFrame::StreamData {
                            stream_id: sid_bin.clone(),
                            text: None,
                            data_base64: Some(BASE64_STANDARD.encode(&bytes)),
                        },
                    );
                }
            }) as Arc<dyn Fn(Vec<u8>) + Send + Sync>)
        } else {
            None
        };

        let srv_close = Arc::clone(self);
        let close_fn: Arc<dyn Fn(Option<u16>, Option<String>) + Send + Sync> =
            Arc::new(move |code, reason| {
                let out_tx = {
                    let mut st = srv_close
                        .inner
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    let Some(sess) = st.sessions.get_mut(&node_id) else {
                        return;
                    };
                    if sess.conn_id != conn_id || sess.streams.remove(&stream_id).is_none() {
                        return;
                    }
                    sess.out_tx.clone()
                };
                Self::send_frame_on(
                    &out_tx,
                    &HubToNodeFrame::StreamClose {
                        stream_id: stream_id.clone(),
                        code,
                        reason,
                    },
                );
            });

        TunnelStreamHandle::new(send_text_fn, send_binary_fn, close_fn)
    }

    fn spawn_body_pump(
        self: &Arc<Self>,
        node_id: String,
        conn_id: u64,
        req_id: String,
        upload_aborted: Arc<AtomicBool>,
        out_tx: mpsc::UnboundedSender<TunnelOutgoingMessage>,
        body: TunnelHttpBody,
    ) {
        let srv = Arc::clone(self);
        tokio::spawn(async move {
            let result: MangosteenResult<()> = match body {
                TunnelHttpBody::Empty => Ok(()),
                TunnelHttpBody::Bytes(bytes) => {
                    for chunk in bytes.chunks(CHUNK_SIZE_BYTES) {
                        if upload_aborted.load(Ordering::SeqCst)
                            || !srv.is_pending_http_active(&node_id, conn_id, &req_id)
                        {
                            return;
                        }
                        Self::send_frame_on(
                            &out_tx,
                            &HubToNodeFrame::HttpReqChunk {
                                req_id: req_id.clone(),
                                data_base64: BASE64_STANDARD.encode(chunk),
                            },
                        );
                    }
                    Ok(())
                }
                TunnelHttpBody::Stream(mut rx) => {
                    while let Some(item) = rx.recv().await {
                        if upload_aborted.load(Ordering::SeqCst)
                            || !srv.is_pending_http_active(&node_id, conn_id, &req_id)
                        {
                            return;
                        }
                        let data = match item {
                            Ok(d) => d,
                            Err(err) => {
                                srv.fail_pending_upload(&node_id, conn_id, &req_id, err);
                                return;
                            }
                        };
                        if data.is_empty() {
                            continue;
                        }
                        for chunk in data.chunks(CHUNK_SIZE_BYTES) {
                            if upload_aborted.load(Ordering::SeqCst)
                                || !srv.is_pending_http_active(&node_id, conn_id, &req_id)
                            {
                                return;
                            }
                            Self::send_frame_on(
                                &out_tx,
                                &HubToNodeFrame::HttpReqChunk {
                                    req_id: req_id.clone(),
                                    data_base64: BASE64_STANDARD.encode(chunk),
                                },
                            );
                        }
                    }
                    Ok(())
                }
            };

            if result.is_ok()
                && !upload_aborted.load(Ordering::SeqCst)
                && srv.is_pending_http_active(&node_id, conn_id, &req_id)
            {
                Self::send_frame_on(&out_tx, &HubToNodeFrame::HttpReqEnd { req_id });
            }
        });
    }

    fn is_pending_http_active(&self, node_id: &str, conn_id: u64, req_id: &str) -> bool {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.sessions
            .get(node_id)
            .is_some_and(|s| s.conn_id == conn_id && s.pending_http.contains_key(req_id))
    }

    fn fail_pending_upload(&self, node_id: &str, conn_id: u64, req_id: &str, err: MangosteenError) {
        let extracted = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(sess) = st.sessions.get_mut(node_id) else {
                return;
            };
            if sess.conn_id != conn_id {
                return;
            }
            let out_tx = sess.out_tx.clone();
            sess.pending_http.remove(req_id).map(|p| (p, out_tx))
        };
        if let Some((mut pending, out_tx)) = extracted
            && !pending.upload_aborted.swap(true, Ordering::SeqCst)
        {
            if let Some(handle) = pending.timer_abort.take() {
                handle.abort();
            }
            if let Some(handle) = pending.cancel_watcher_abort.take() {
                handle.abort();
            }
            if !pending.head_resolved
                && let Some(head_tx) = pending.head_tx.take()
            {
                let _ = head_tx.send(Err(err));
            }
            Self::send_frame_on(
                &out_tx,
                &HubToNodeFrame::HttpReqAbort {
                    req_id: req_id.to_string(),
                },
            );
        }
    }

    fn abort_pending_http(&self, node_id: &str, conn_id: u64, req_id: &str) {
        let extracted = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(sess) = st.sessions.get_mut(node_id) else {
                return;
            };
            if sess.conn_id != conn_id {
                return;
            }
            let out_tx = sess.out_tx.clone();
            sess.pending_http.remove(req_id).map(|p| (p, out_tx))
        };
        if let Some((mut pending, out_tx)) = extracted {
            pending.upload_aborted.store(true, Ordering::SeqCst);
            if let Some(handle) = pending.timer_abort.take() {
                handle.abort();
            }
            if let Some(handle) = pending.cancel_watcher_abort.take() {
                handle.abort();
            }
            Self::send_frame_on(
                &out_tx,
                &HubToNodeFrame::HttpReqAbort {
                    req_id: req_id.to_string(),
                },
            );
        }
    }

    fn spawn_body_cancel_watcher(
        self: &Arc<Self>,
        node_id: &str,
        conn_id: u64,
        req_id: &str,
        body_tx: mpsc::Sender<MangosteenResult<Vec<u8>>>,
    ) -> Option<AbortHandle> {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return None;
        };
        let srv = Arc::clone(self);
        let nid = node_id.to_string();
        let rid = req_id.to_string();
        let task = handle.spawn(async move {
            body_tx.closed().await;
            srv.abort_pending_http(&nid, conn_id, &rid);
        });
        Some(task.abort_handle())
    }

    fn spawn_http_timeout(
        self: &Arc<Self>,
        node_id: &str,
        conn_id: u64,
        req_id: &str,
        timeout_ms: u64,
        label: &'static str,
    ) -> Option<AbortHandle> {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return None;
        };
        let weak = Arc::downgrade(self);
        let nid = node_id.to_string();
        let rid = req_id.to_string();
        let task = handle.spawn(async move {
            tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
            let Some(srv) = weak.upgrade() else {
                return;
            };
            let extracted = {
                let mut st = srv.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                let Some(sess) = st.sessions.get_mut(&nid) else {
                    return;
                };
                if sess.conn_id != conn_id {
                    return;
                }
                let node_name = sess.name.clone();
                let out_tx = sess.out_tx.clone();
                sess.pending_http
                    .remove(&rid)
                    .map(|p| (node_name, out_tx, p))
            };
            if let Some((node_name, out_tx, mut pending)) = extracted {
                pending.upload_aborted.store(true, Ordering::SeqCst);
                if let Some(handle) = pending.cancel_watcher_abort.take() {
                    handle.abort();
                }
                Self::send_frame_on(&out_tx, &HubToNodeFrame::HttpReqAbort { req_id: rid });
                let err = MangosteenError::new(
                    MangosteenErrorCode::NodeUnreachable,
                    format!("远端节点「{node_name}」{label}"),
                );
                if !pending.head_resolved {
                    if let Some(head_tx) = pending.head_tx.take() {
                        let _ = head_tx.send(Err(err));
                    }
                } else if let Some(body_tx) = pending.body_tx.take() {
                    let _ = body_tx.try_send(Err(err));
                }
            }
        });
        Some(task.abort_handle())
    }

    fn apply_snapshot_locked(
        st: &mut ServerState,
        node_id: &str,
        snapshot: NodeRuntimeSnapshot,
        persist_meta: bool,
    ) -> SnapshotEffects {
        let Some(session) = st.sessions.get_mut(node_id) else {
            return SnapshotEffects::default();
        };

        let snap_runtime_id = normalize_optional_runtime_id(snapshot.runtime_id.as_deref())
            .or_else(|| session.meta.runtime_id.clone());
        let snap_protocol_version = snapshot.protocol_version.or(session.meta.protocol_version);
        let snap_capabilities = normalize_optional_capabilities(snapshot.capabilities.as_deref())
            .or_else(|| session.meta.capabilities.clone());

        let mut meta_changed = false;
        let mut new_runtime_id_to_warn = None;

        if let Some(ref rid) = snap_runtime_id
            && session.meta.runtime_id.as_deref() != Some(rid.as_str())
        {
            session.meta.runtime_id = Some(rid.clone());
            meta_changed = true;
            new_runtime_id_to_warn = Some(rid.clone());
        }
        if snap_protocol_version.is_some() && snap_protocol_version != session.meta.protocol_version
        {
            session.meta.protocol_version = snap_protocol_version;
            meta_changed = true;
        }
        if snap_capabilities.is_some() && snap_capabilities != session.meta.capabilities {
            session.meta.capabilities = snap_capabilities.clone();
            meta_changed = true;
        }

        let normalized = NodeRuntimeSnapshot {
            runtime_id: snap_runtime_id,
            protocol_version: snap_protocol_version,
            capabilities: snap_capabilities,
            projects: snapshot.projects,
            harnesses: snapshot.harnesses,
            active_runs: snapshot.active_runs,
            pending_elicitations: snapshot.pending_elicitations,
            active_cooldowns: snapshot.active_cooldowns,
            pool_cooldowns: snapshot.pool_cooldowns,
            model_visibility: snapshot.model_visibility,
            terminal: snapshot.terminal,
        };

        let terminal_disabled =
            normalized.terminal.as_ref().and_then(|t| t.allow_remote) != Some(true);
        let sig = projects_signature(&normalized.projects);
        let should_persist = persist_meta || meta_changed || sig != session.cached_projects_sig;
        let cache_update = if should_persist {
            session.cached_projects_sig = sig;
            Some(NodeCacheUpdate {
                last_seen_at: Some(now_millis()),
                meta: (persist_meta || meta_changed).then(|| session.meta.clone()),
                projects: Some(normalized.projects.clone()),
            })
        } else {
            None
        };

        let pending_ids: Vec<String> = normalized
            .pending_elicitations
            .iter()
            .filter(|item| !item.elicitation_id.is_empty())
            .map(|item| item.elicitation_id.clone())
            .collect();

        session.snapshot = normalized;

        st.elicitation_owner.retain(|_, owner| owner != node_id);
        for eid in pending_ids {
            let existing_online = st.elicitation_owner.get(&eid).is_some_and(|owner| {
                owner == LOCAL_NODE_ID || st.sessions.get(owner).is_some_and(|s| s.handshaked)
            });
            if !existing_online {
                st.elicitation_owner.insert(eid, node_id.to_string());
            }
        }

        SnapshotEffects {
            new_runtime_id_to_warn,
            terminal_disabled,
            cache_update,
        }
    }

    fn run_snapshot_effects(&self, node_id: &str, effects: SnapshotEffects) {
        if let Some(rid) = effects.new_runtime_id_to_warn {
            self.warn_if_duplicate_runtime_id(node_id, &rid);
        }
        if effects.terminal_disabled
            && let Some(cb) = &self.inner.on_node_terminal_disabled
        {
            cb(node_id);
        }
        if let Some(update) = effects.cache_update {
            let _ = update_registered_node_cache(node_id, &update, Some(&self.inner.hub_dir));
        }
    }

    fn warn_if_duplicate_runtime_id(&self, node_id: &str, runtime_id: &str) {
        let mut conflicts = Vec::new();
        if self.inner.local_runtime_id.as_deref() == Some(runtime_id) {
            conflicts.push(LOCAL_NODE_ID.to_string());
        }
        if let Ok(records) = list_registered_nodes(Some(&self.inner.hub_dir)) {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            for rec in records {
                if rec.id == node_id {
                    continue;
                }
                let other_rid = st
                    .sessions
                    .get(&rec.id)
                    .and_then(|s| {
                        s.meta
                            .runtime_id
                            .as_deref()
                            .or(s.snapshot.runtime_id.as_deref())
                    })
                    .or_else(|| rec.last_meta.as_ref().and_then(|m| m.runtime_id.as_deref()));
                if other_rid == Some(runtime_id) {
                    conflicts.push(rec.id);
                }
            }
        }
        if !conflicts.is_empty() {
            let msg = format!(
                "[mangosteen] duplicate runtimeId warning: node \"{node_id}\" shares runtimeId {runtime_id} with {}",
                conflicts.join(", ")
            );
            warn!("{msg}");
            if let Some(cb) = &self.inner.on_warning {
                cb(msg);
            }
        }
    }

    fn tick_heartbeat(&self) {
        self.revalidate_sessions_against_registry();
        let now = now_millis();
        let timeout_ms = self.inner.heartbeat_timeout_ms as i64;

        let (timed_out, ping_targets) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut timed_out_ids = Vec::new();
            let mut ping_targets = Vec::new();
            for (nid, session) in &st.sessions {
                if now - session.last_pong_at > timeout_ms {
                    timed_out_ids.push(nid.clone());
                } else {
                    ping_targets.push(session.out_tx.clone());
                }
            }
            let mut timed_out = Vec::with_capacity(timed_out_ids.len());
            for nid in timed_out_ids {
                if let Some(session) = st.sessions.remove(&nid) {
                    timed_out.push(Self::extract_cleanup_actions(
                        &mut st.elicitation_owner,
                        session,
                        Some(4008),
                        Some("heartbeat timeout"),
                        true,
                    ));
                }
            }
            (timed_out, ping_targets)
        };

        for actions in timed_out {
            let _ = actions.out_tx.send(TunnelOutgoingMessage::Close {
                code: 4008,
                reason: "heartbeat timeout".to_string(),
            });
            self.finish_cleanup_actions(actions);
        }

        let ping = HubToNodeFrame::Ping { at: now };
        for tx in ping_targets {
            Self::send_frame_on(&tx, &ping);
        }
    }

    fn send_frame_on(tx: &mpsc::UnboundedSender<TunnelOutgoingMessage>, frame: &HubToNodeFrame) {
        if let Ok(json) = serde_json::to_string(frame) {
            let _ = tx.send(TunnelOutgoingMessage::Text(json));
        }
    }

    fn extract_cleanup_actions(
        elicitation_owner: &mut HashMap<String, String>,
        mut session: ConnectedNodeSession,
        code: Option<u16>,
        reason: Option<&str>,
        emit_offline: bool,
    ) -> CleanedSessionActions {
        let mut pending_heads = Vec::new();
        let mut pending_bodies = Vec::new();
        for (_, mut pending) in session.pending_http.drain() {
            pending.upload_aborted.store(true, Ordering::SeqCst);
            if let Some(handle) = pending.timer_abort.take() {
                handle.abort();
            }
            if let Some(handle) = pending.cancel_watcher_abort.take() {
                handle.abort();
            }
            if !pending.head_resolved {
                if let Some(tx) = pending.head_tx.take() {
                    pending_heads.push(tx);
                }
            } else if let Some(tx) = pending.body_tx.take() {
                pending_bodies.push(tx);
            }
        }
        let streams: Vec<TunnelStreamCallbacks> =
            session.streams.drain().map(|(_, cb)| cb).collect();
        elicitation_owner.retain(|_, owner| owner != &session.node_id);

        CleanedSessionActions {
            node_id: session.node_id,
            node_name: session.name,
            handshaked: session.handshaked,
            emit_offline,
            close_code: code.unwrap_or(1001),
            close_reason: reason.unwrap_or("node disconnected").to_string(),
            pending_heads,
            pending_bodies,
            streams,
            out_tx: session.out_tx,
        }
    }

    fn finish_cleanup_actions(&self, actions: CleanedSessionActions) {
        let err = MangosteenError::new(
            MangosteenErrorCode::NodeOffline,
            format!("设备节点「{}」已断开连接", actions.node_name),
        );
        for tx in actions.pending_heads {
            let _ = tx.send(Err(err.clone()));
        }
        for tx in actions.pending_bodies {
            let _ = tx.try_send(Err(err.clone()));
        }
        for handler in actions.streams {
            (handler.on_close)(Some(actions.close_code), Some(actions.close_reason.clone()));
        }
        if actions.handshaked {
            let _ = update_registered_node_cache(
                &actions.node_id,
                &NodeCacheUpdate {
                    last_seen_at: Some(now_millis()),
                    meta: None,
                    projects: None,
                },
                Some(&self.inner.hub_dir),
            );
            if actions.emit_offline {
                if let Some(cb) = &self.inner.on_node_state_change {
                    cb(&actions.node_id, false);
                }
                if let Some(cb) = &self.inner.on_node_event {
                    cb(
                        &actions.node_id,
                        json!({
                            "type": "hub.updated",
                            "reason": "node.offline",
                            "nodeId": actions.node_id,
                            "nodeName": actions.node_name,
                            "at": now_millis(),
                        }),
                    );
                }
            }
        }
    }
}

impl Drop for NodeTunnelServer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Default)]
struct SnapshotEffects {
    new_runtime_id_to_warn: Option<String>,
    terminal_disabled: bool,
    cache_update: Option<NodeCacheUpdate>,
}

/// Concrete `RemotePromoteBridge` adapter backed by `Arc<NodeTunnelServer>`.
pub struct NodeTunnelPromoteBridge {
    server: Arc<NodeTunnelServer>,
}

impl NodeTunnelPromoteBridge {
    pub fn new(server: Arc<NodeTunnelServer>) -> Self {
        Self { server }
    }

    pub fn server(&self) -> &Arc<NodeTunnelServer> {
        &self.server
    }
}

fn sanitize_multipart_filename(name: &str) -> String {
    name.replace(['"', '\r', '\n'], "_")
}

fn build_multipart_upload_body(files: &[RemoteUploadFile]) -> (String, Vec<u8>) {
    let boundary = format!("----mgsPromoteBoundary{}", Uuid::new_v4().simple());
    let mut body = Vec::new();
    for file in files {
        let safe_name = sanitize_multipart_filename(&file.name);
        let mime = if file.mime_type.trim().is_empty() {
            "application/octet-stream"
        } else {
            file.mime_type.trim()
        };
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"files\"; filename=\"{safe_name}\"\r\n")
                .as_bytes(),
        );
        body.extend_from_slice(format!("Content-Type: {mime}\r\n\r\n").as_bytes());
        body.extend_from_slice(&file.bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

impl RemotePromoteBridge for NodeTunnelPromoteBridge {
    fn is_node_online(&self, node_id: &str) -> bool {
        self.server.is_node_online(node_id)
    }

    fn list_remote_projects(&self) -> Vec<RemoteProjectInfo> {
        self.server
            .list_remote_projects()
            .unwrap_or_default()
            .into_iter()
            .map(|p| RemoteProjectInfo {
                id: p.project.id,
                name: p.project.name,
                root: p.project.root,
                node_name: p.node_name,
                is_git_repo: p.project.is_git_repo,
            })
            .collect()
    }

    fn upload_attachments<'a>(
        &'a self,
        node_id: &'a str,
        files: Vec<RemoteUploadFile>,
    ) -> BoxPromoteFuture<'a, MangosteenResult<Vec<RemoteUploadedAttachment>>> {
        let server = Arc::clone(&self.server);
        let node_id = node_id.to_string();
        Box::pin(async move {
            let (content_type, body_bytes) = build_multipart_upload_body(&files);
            let req = TunnelHttpRequest::new("POST", "/api/uploads")
                .with_header("content-type", content_type)
                .with_bytes_body(body_bytes);
            let res = server
                .proxy_http(&node_id, req, "/api/uploads", ProxyHttpOptions::default())
                .await?;
            let is_ok = res.is_ok();
            let text = res.text().await?;
            let parsed: Option<Value> = serde_json::from_str(&text).ok();
            let attachments = parsed
                .as_ref()
                .and_then(|v| v.get("attachments"))
                .and_then(|a| {
                    serde_json::from_value::<Vec<RemoteUploadedAttachment>>(a.clone()).ok()
                });

            if !is_ok || attachments.is_none() {
                let message = parsed
                    .as_ref()
                    .and_then(|v| v.get("error"))
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("跨设备转入时附件上传失败");
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    message,
                ));
            }
            Ok(attachments.unwrap_or_default())
        })
    }

    fn request_json<'a>(
        &'a self,
        node_id: &'a str,
        method: &'a str,
        path: &'a str,
        body: Value,
    ) -> BoxPromoteFuture<'a, MangosteenResult<Value>> {
        let server = Arc::clone(&self.server);
        let node_id = node_id.to_string();
        let method = method.to_string();
        let path = path.to_string();
        Box::pin(async move {
            server
                .request_json::<Value>(&node_id, &method, &path, Some(&body), None)
                .await
        })
    }
}

impl NodeTunnelServer {
    /// Creates a `RemotePromoteBridge` adapter backed by this `NodeTunnelServer`.
    pub fn promote_bridge(self: &Arc<Self>) -> NodeTunnelPromoteBridge {
        NodeTunnelPromoteBridge::new(Arc::clone(self))
    }
}

/// Helper to build a JSON error envelope (`{ "error": { "code": ..., "message": ... } }`).
pub fn error_json_value(
    code: MangosteenErrorCode,
    message: &str,
    details: Option<Map<String, Value>>,
) -> Value {
    let err = match details {
        Some(d) => MangosteenError::with_details(code, message, d),
        None => MangosteenError::new(code, message),
    };
    json!({ "error": err })
}
