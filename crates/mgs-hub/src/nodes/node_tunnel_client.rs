//! Outbound WebSocket tunnel client running on remote execution nodes.
//!
//! Mirrors `src/hub/nodes/node_tunnel_client.ts` with 100% wire, security,
//! body-limit, streaming, stream-multiplexing, and reconnect-backoff parity.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
use mgs_core::runtime_lease::RUNTIME_PROTOCOL_VERSION;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::task::AbortHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use url::Url;

use super::types::{
    HubToNodeFrame, NodeRuntimeSnapshot, NodeToHubFrame, StreamOpenPayload, TunnelHttpBody,
    TunnelHttpRequest, TunnelHttpResponse,
};

pub const CHUNK_SIZE_BYTES: usize = 64 * 1024;
pub const MAX_TUNNEL_BODY_BYTES: usize = 64 * 1024 * 1024;
pub const DEFAULT_BASE_RECONNECT_MS: u64 = 1_000;
pub const DEFAULT_MAX_RECONNECT_MS: u64 = 30_000;

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn node_platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn node_arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

fn current_hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: `gethostname` writes a NUL-terminated string up to `buf.len()` bytes.
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if let Ok(s) = std::str::from_utf8(&buf[..end])
                && !s.is_empty()
            {
                return s.to_string();
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "unknown".to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeClientStatus {
    Connecting,
    Connected,
    Reconnecting,
    AuthFailed,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClientStreamKind {
    Terminal,
    PreviewWs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodeHttpContext {
    pub is_local: bool,
}

pub type BoxHttpFuture = Pin<Box<dyn Future<Output = TunnelHttpResponse> + Send>>;

pub type NodeSnapshotFn = Arc<dyn Fn() -> NodeRuntimeSnapshot + Send + Sync>;
pub type NodeHttpHandler =
    Arc<dyn Fn(TunnelHttpRequest, NodeHttpContext) -> BoxHttpFuture + Send + Sync>;
pub type NodePreviewHttpHandler =
    Arc<dyn Fn(u16, TunnelHttpRequest, String, Option<String>) -> BoxHttpFuture + Send + Sync>;
pub type NodeStatusChangeCallback = Arc<dyn Fn(NodeClientStatus, Option<String>) + Send + Sync>;

/// Handle returned by terminal or preview-WS openers on the execution node.
pub struct NodeTerminalStreamHandle {
    pub write: Arc<dyn Fn(String) + Send + Sync>,
    pub write_binary: Option<Arc<dyn Fn(Vec<u8>) + Send + Sync>>,
    pub close: Arc<dyn Fn() + Send + Sync>,
}

impl NodeTerminalStreamHandle {
    pub fn write(&self, text: String) {
        (self.write)(text);
    }

    pub fn write_binary(&self, bytes: Vec<u8>) {
        if let Some(cb) = &self.write_binary {
            cb(bytes);
        }
    }

    pub fn close(&self) {
        (self.close)();
    }
}

pub struct NodeTerminalCallbacks {
    pub on_message: Arc<dyn Fn(String) + Send + Sync>,
    pub on_close: Arc<dyn Fn(Option<u16>, Option<String>) + Send + Sync>,
}

pub struct NodePreviewWsCallbacks {
    pub on_open: Arc<dyn Fn(Option<String>) + Send + Sync>,
    pub on_message: Arc<dyn Fn(String) + Send + Sync>,
    pub on_binary: Arc<dyn Fn(Vec<u8>) + Send + Sync>,
    pub on_close: Arc<dyn Fn(Option<u16>, Option<String>) + Send + Sync>,
}

pub type NodeTerminalOpener = Arc<
    dyn Fn(&str, Option<i64>, NodeTerminalCallbacks) -> Option<NodeTerminalStreamHandle>
        + Send
        + Sync,
>;

pub type NodePreviewWsOpener = Arc<
    dyn Fn(
            u16,
            &str,
            Option<Vec<String>>,
            NodePreviewWsCallbacks,
            Option<String>,
        ) -> Option<NodeTerminalStreamHandle>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub struct NodeTunnelClientOptions {
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
    pub version: String,
    pub commit: Option<String>,
    pub runtime_id: Option<String>,
    pub protocol_version: Option<u32>,
    pub capabilities: Option<Vec<String>>,
    pub base_reconnect_ms: Option<u64>,
    pub max_reconnect_ms: Option<u64>,
    pub get_snapshot: NodeSnapshotFn,
    pub handle_http: NodeHttpHandler,
    pub handle_preview_http: Option<NodePreviewHttpHandler>,
    pub open_terminal: Option<NodeTerminalOpener>,
    pub open_preview_ws: Option<NodePreviewWsOpener>,
    pub on_status_change: Option<NodeStatusChangeCallback>,
}

/// Converts an HTTP(S) Hub base URL into its `/ws/node` WebSocket endpoint URL.
pub fn hub_ws_url(hub_url: &str) -> MangosteenResult<String> {
    let mut parsed = Url::parse(hub_url.trim()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的 Hub 地址: {hub_url}"),
        )
    })?;
    let ws_scheme = if parsed.scheme() == "https" {
        "wss"
    } else {
        "ws"
    };
    parsed.set_scheme(ws_scheme).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无法构建 WebSocket 地址: {hub_url}"),
        )
    })?;
    parsed.set_path("/ws/node");
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed.to_string())
}

struct IncomingHttpRequest {
    req_id: String,
    preview_port: Option<u16>,
    preview_task_id: Option<String>,
    is_local: bool,
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    chunks: Vec<Vec<u8>>,
    total_bytes: usize,
    aborted: bool,
}

struct ActiveStreamEntry {
    kind: ClientStreamKind,
    handle: NodeTerminalStreamHandle,
}

enum ClientOutgoing {
    Text(String),
    Close { code: u16, reason: String },
}

struct ClientState {
    status: NodeClientStatus,
    started: bool,
    stopped: bool,
    reconnect_attempts: u32,
    out_tx: Option<mpsc::UnboundedSender<ClientOutgoing>>,
    incoming_http: HashMap<String, IncomingHttpRequest>,
    aborted_requests: HashSet<String>,
    active_streams: HashMap<String, ActiveStreamEntry>,
    connected_waiters: Vec<oneshot::Sender<MangosteenResult<()>>>,
    snapshot_timer_abort: Option<AbortHandle>,
    loop_abort: Option<AbortHandle>,
}

struct ClientInner {
    options: NodeTunnelClientOptions,
    base_reconnect_ms: u64,
    max_reconnect_ms: u64,
    stop_notify: Notify,
    state: Mutex<ClientState>,
}

pub struct NodeTunnelClient {
    inner: Arc<ClientInner>,
}

impl NodeTunnelClient {
    pub fn new(options: NodeTunnelClientOptions) -> Arc<Self> {
        let base_reconnect_ms = options
            .base_reconnect_ms
            .unwrap_or(DEFAULT_BASE_RECONNECT_MS);
        let max_reconnect_ms = options.max_reconnect_ms.unwrap_or(DEFAULT_MAX_RECONNECT_MS);

        Arc::new(Self {
            inner: Arc::new(ClientInner {
                options,
                base_reconnect_ms,
                max_reconnect_ms,
                stop_notify: Notify::new(),
                state: Mutex::new(ClientState {
                    status: NodeClientStatus::Connecting,
                    started: false,
                    stopped: false,
                    reconnect_attempts: 0,
                    out_tx: None,
                    incoming_http: HashMap::new(),
                    aborted_requests: HashSet::new(),
                    active_streams: HashMap::new(),
                    connected_waiters: Vec::new(),
                    snapshot_timer_abort: None,
                    loop_abort: None,
                }),
            }),
        })
    }

    pub fn start(self: &Arc<Self>) {
        let should_spawn = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.stopped || st.started {
                false
            } else {
                st.started = true;
                true
            }
        };
        if !should_spawn {
            return;
        }
        let client = Arc::clone(self);
        let task = tokio::spawn(async move {
            client.run_loop().await;
        });
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.stopped {
            task.abort();
        } else {
            st.loop_abort = Some(task.abort_handle());
        }
    }

    pub fn get_status(&self) -> NodeClientStatus {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .status
    }

    pub async fn wait_until_connected(&self, timeout: Duration) -> MangosteenResult<()> {
        let rx = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.status == NodeClientStatus::Connected {
                return Ok(());
            }
            if st.stopped {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NodeOffline,
                    "Node client stopped",
                ));
            }
            let (tx, rx) = oneshot::channel();
            st.connected_waiters.push(tx);
            rx
        };

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                "Node client stopped",
            )),
            Err(_) => Err(MangosteenError::new(
                MangosteenErrorCode::NodeUnreachable,
                "Timed out waiting for node tunnel connection",
            )),
        }
    }

    pub fn send_event(&self, event: Value) {
        let out_tx = {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.status != NodeClientStatus::Connected {
                return;
            }
            st.out_tx.clone()
        };
        if let Some(tx) = out_tx {
            Self::send_frame_on(&tx, &NodeToHubFrame::Event { event });
        }
    }

    pub fn schedule_snapshot_push(self: &Arc<Self>, delay_ms: u64) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.status != NodeClientStatus::Connected || st.stopped {
            return;
        }
        if st.snapshot_timer_abort.is_some() {
            return;
        }
        let client = Arc::clone(self);
        let task = handle.spawn(async move {
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            let out_tx = {
                let mut st = client.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.snapshot_timer_abort = None;
                if st.status != NodeClientStatus::Connected || st.stopped {
                    return;
                }
                st.out_tx.clone()
            };
            if let Some(tx) = out_tx {
                let snapshot = client.build_enriched_snapshot();
                Self::send_frame_on(&tx, &NodeToHubFrame::Snapshot { snapshot });
            }
        });
        st.snapshot_timer_abort = Some(task.abort_handle());
    }

    pub fn close_streams_by_kind(&self, kind: ClientStreamKind, code: u16, reason: &str) {
        let (closed_handles, out_tx) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut matched_ids = Vec::new();
            for (sid, entry) in &st.active_streams {
                if entry.kind == kind {
                    matched_ids.push(sid.clone());
                }
            }
            let mut closed = Vec::with_capacity(matched_ids.len());
            for sid in matched_ids {
                if let Some(entry) = st.active_streams.remove(&sid) {
                    closed.push((sid, entry.handle));
                }
            }
            (closed, st.out_tx.clone())
        };

        for (stream_id, handle) in closed_handles {
            handle.close();
            if let Some(tx) = &out_tx {
                Self::send_frame_on(
                    tx,
                    &NodeToHubFrame::StreamClose {
                        stream_id,
                        code: Some(code),
                        reason: Some(reason.to_string()),
                    },
                );
            }
        }
    }

    pub fn stop(&self) {
        let (waiters, handles, out_tx, notify_status) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.stopped {
                return;
            }
            st.stopped = true;
            st.status = NodeClientStatus::Stopped;
            if let Some(h) = st.snapshot_timer_abort.take() {
                h.abort();
            }
            if let Some(h) = st.loop_abort.take() {
                h.abort();
            }
            st.incoming_http.clear();
            st.aborted_requests.clear();
            let handles: Vec<NodeTerminalStreamHandle> = st
                .active_streams
                .drain()
                .map(|(_, entry)| entry.handle)
                .collect();
            let out_tx = st.out_tx.take();
            let waiters = std::mem::take(&mut st.connected_waiters);
            (waiters, handles, out_tx, true)
        };

        self.inner.stop_notify.notify_waiters();

        if let Some(tx) = out_tx {
            let _ = tx.send(ClientOutgoing::Close {
                code: 1000,
                reason: "node stopping".to_string(),
            });
        }
        for handle in handles {
            handle.close();
        }
        for waiter in waiters {
            let _ = waiter.send(Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                "Node client stopped",
            )));
        }
        if notify_status && let Some(cb) = &self.inner.options.on_status_change {
            cb(NodeClientStatus::Stopped, None);
        }
    }

    fn set_status(&self, next: NodeClientStatus, detail: Option<String>) {
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.stopped && next != NodeClientStatus::Stopped {
                return;
            }
            st.status = next;
        }
        if let Some(cb) = &self.inner.options.on_status_change {
            cb(next, detail);
        }
    }

    fn build_enriched_snapshot(&self) -> NodeRuntimeSnapshot {
        let mut snap = (self.inner.options.get_snapshot)();
        if snap.runtime_id.is_none() {
            snap.runtime_id.clone_from(&self.inner.options.runtime_id);
        }
        if snap.protocol_version.is_none() {
            snap.protocol_version = self.inner.options.protocol_version;
        }
        if snap.capabilities.is_none() {
            snap.capabilities
                .clone_from(&self.inner.options.capabilities);
        }
        snap
    }

    fn send_frame_on(tx: &mpsc::UnboundedSender<ClientOutgoing>, frame: &NodeToHubFrame) {
        if let Ok(text) = serde_json::to_string(frame) {
            let _ = tx.send(ClientOutgoing::Text(text));
        }
    }

    fn send_frame(&self, frame: &NodeToHubFrame) {
        let tx = {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.out_tx.clone()
        };
        if let Some(tx) = tx {
            Self::send_frame_on(&tx, frame);
        }
    }

    fn close_active_resources(&self) {
        let handles: Vec<NodeTerminalStreamHandle> = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.out_tx = None;
            st.incoming_http.clear();
            st.aborted_requests.clear();
            if let Some(h) = st.snapshot_timer_abort.take() {
                h.abort();
            }
            st.active_streams
                .drain()
                .map(|(_, entry)| entry.handle)
                .collect()
        };
        for handle in handles {
            handle.close();
        }
    }

    async fn run_loop(self: &Arc<Self>) {
        loop {
            let (stopped, attempts) = {
                let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                (st.stopped, st.reconnect_attempts)
            };
            if stopped {
                return;
            }

            let initial_status = if attempts == 0 {
                NodeClientStatus::Connecting
            } else {
                NodeClientStatus::Reconnecting
            };
            self.set_status(initial_status, None);

            let ws_url = match hub_ws_url(&self.inner.options.hub_url) {
                Ok(u) => u,
                Err(err) => {
                    self.set_status(NodeClientStatus::AuthFailed, Some(err.message));
                    if self.sleep_reconnect(true).await {
                        return;
                    }
                    continue;
                }
            };

            let mut request = match ws_url.into_client_request() {
                Ok(req) => req,
                Err(err) => {
                    self.set_status(NodeClientStatus::Reconnecting, Some(err.to_string()));
                    if self.sleep_reconnect(false).await {
                        return;
                    }
                    continue;
                }
            };
            let auth_header = format!("Bearer {}", self.inner.options.token);
            if let Ok(val) = HeaderValue::from_str(&auth_header) {
                request.headers_mut().insert(AUTHORIZATION, val);
            }
            if let Ok(val) = HeaderValue::from_str(&self.inner.options.node_id) {
                request
                    .headers_mut()
                    .insert(HeaderName::from_static("x-mangosteen-node-id"), val);
            }

            let connect_res = tokio::select! {
                res = connect_async(request) => res,
                _ = self.inner.stop_notify.notified() => return,
            };

            let ws_stream = match connect_res {
                Ok((stream, _resp)) => stream,
                Err(WsError::Http(resp))
                    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 =>
                {
                    self.set_status(
                        NodeClientStatus::AuthFailed,
                        Some("节点认证失败".to_string()),
                    );
                    if self.sleep_reconnect(true).await {
                        return;
                    }
                    continue;
                }
                Err(_) => {
                    if self.sleep_reconnect(false).await {
                        return;
                    }
                    continue;
                }
            };

            if self
                .inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .stopped
            {
                return;
            }

            let (mut ws_sink, mut ws_rx) = ws_stream.split();
            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<ClientOutgoing>();
            {
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.stopped {
                    return;
                }
                st.out_tx = Some(out_tx.clone());
            }

            // Send initial `hello` frame.
            let snapshot = self.build_enriched_snapshot();
            let runtime_id = self
                .inner
                .options
                .runtime_id
                .clone()
                .or_else(|| snapshot.runtime_id.clone());
            let capabilities = self
                .inner
                .options
                .capabilities
                .clone()
                .or_else(|| snapshot.capabilities.clone());
            let protocol_version = self
                .inner
                .options
                .protocol_version
                .or(snapshot.protocol_version)
                .unwrap_or(RUNTIME_PROTOCOL_VERSION);

            Self::send_frame_on(
                &out_tx,
                &NodeToHubFrame::Hello {
                    protocol_version: Some(protocol_version),
                    node_id: self.inner.options.node_id.clone(),
                    runtime_id,
                    capabilities,
                    version: self.inner.options.version.clone(),
                    commit: self.inner.options.commit.clone(),
                    platform: node_platform_name().to_string(),
                    arch: node_arch_name().to_string(),
                    hostname: current_hostname(),
                    snapshot,
                },
            );

            let writer = tokio::spawn(async move {
                while let Some(msg) = out_rx.recv().await {
                    match msg {
                        ClientOutgoing::Text(text) => {
                            if ws_sink.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                        ClientOutgoing::Close { code, reason } => {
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
            let mut close_reason = String::new();

            loop {
                tokio::select! {
                    _ = self.inner.stop_notify.notified() => {
                        writer.abort();
                        self.close_active_resources();
                        return;
                    }
                    next = ws_rx.next() => {
                        match next {
                            Some(Ok(Message::Text(text))) => {
                                if let Ok(frame) = serde_json::from_str::<HubToNodeFrame>(text.as_str()) {
                                    self.handle_frame(frame);
                                }
                            }
                            Some(Ok(Message::Binary(bytes))) => {
                                if let Ok(text) = std::str::from_utf8(&bytes)
                                    && let Ok(frame) = serde_json::from_str::<HubToNodeFrame>(text)
                                {
                                    self.handle_frame(frame);
                                }
                            }
                            Some(Ok(Message::Close(cf))) => {
                                if let Some(frame) = cf {
                                    close_code = Some(frame.code.into());
                                    close_reason = frame.reason.to_string();
                                }
                                break;
                            }
                            Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
                            Some(Err(_)) | None => break,
                        }
                    }
                }
            }

            writer.abort();
            self.close_active_resources();

            if self
                .inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .stopped
            {
                return;
            }

            let slow = match close_code {
                Some(4026) => {
                    self.set_status(
                        NodeClientStatus::AuthFailed,
                        Some(format!("协议版本不兼容: {close_reason}")),
                    );
                    true
                }
                Some(1008) | Some(4003) => {
                    let msg = if close_reason.is_empty() {
                        "节点认证失败".to_string()
                    } else {
                        close_reason
                    };
                    self.set_status(NodeClientStatus::AuthFailed, Some(msg));
                    true
                }
                _ => false,
            };

            if self.sleep_reconnect(slow).await {
                return;
            }
        }
    }

    async fn sleep_reconnect(&self, slow: bool) -> bool {
        let delay_ms = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.stopped {
                return true;
            }
            st.reconnect_attempts = st.reconnect_attempts.saturating_add(1);
            let exp_pow = st.reconnect_attempts.saturating_sub(1).min(5);
            let base = if slow {
                self.inner.base_reconnect_ms.saturating_mul(5).max(5_000)
            } else {
                self.inner.base_reconnect_ms
            };
            let exp = self
                .inner
                .max_reconnect_ms
                .min(base.saturating_mul(1u64 << exp_pow));
            let jitter_cap = 500u64.min((exp as f64 * 0.2) as u64);
            let jitter = if jitter_cap > 0 {
                rand::thread_rng().gen_range(0..jitter_cap)
            } else {
                0
            };
            exp.saturating_add(jitter)
        };

        let secs = ((delay_ms as f64) / 1000.0).round() as u64;
        self.set_status(
            NodeClientStatus::Reconnecting,
            Some(format!("将在 {secs}s 后重连")),
        );

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {
                self.inner.state.lock().unwrap_or_else(|e| e.into_inner()).stopped
            }
            _ = self.inner.stop_notify.notified() => true,
        }
    }

    fn handle_frame(self: &Arc<Self>, frame: HubToNodeFrame) {
        match frame {
            HubToNodeFrame::HelloAck { node_name, .. } => {
                let waiters = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.reconnect_attempts = 0;
                    st.status = NodeClientStatus::Connected;
                    std::mem::take(&mut st.connected_waiters)
                };
                if let Some(cb) = &self.inner.options.on_status_change {
                    cb(
                        NodeClientStatus::Connected,
                        Some(format!(
                            "已连接到 {} ({node_name})",
                            self.inner.options.hub_url
                        )),
                    );
                }
                for waiter in waiters {
                    let _ = waiter.send(Ok(()));
                }
            }

            HubToNodeFrame::Ping { at: _ } => {
                self.send_frame(&NodeToHubFrame::Pong { at: now_millis() });
            }

            HubToNodeFrame::HttpReq {
                req_id,
                method,
                path,
                headers,
                has_body,
                is_local,
            } => {
                let effective_local = is_local == Some(true);
                if !has_body {
                    self.spawn_execute_http(
                        req_id,
                        method,
                        path,
                        headers,
                        None,
                        effective_local,
                        None,
                        None,
                    );
                } else {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.incoming_http.insert(
                        req_id.clone(),
                        IncomingHttpRequest {
                            req_id,
                            preview_port: None,
                            preview_task_id: None,
                            is_local: effective_local,
                            method,
                            path,
                            headers,
                            chunks: Vec::new(),
                            total_bytes: 0,
                            aborted: false,
                        },
                    );
                }
            }

            HubToNodeFrame::PreviewHttpReq {
                req_id,
                port,
                task_id,
                method,
                path,
                headers,
                has_body,
            } => {
                if !has_body {
                    self.spawn_execute_http(
                        req_id,
                        method,
                        path,
                        headers,
                        None,
                        false,
                        Some(port),
                        task_id,
                    );
                } else {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.incoming_http.insert(
                        req_id.clone(),
                        IncomingHttpRequest {
                            req_id,
                            preview_port: Some(port),
                            preview_task_id: task_id,
                            is_local: false,
                            method,
                            path,
                            headers,
                            chunks: Vec::new(),
                            total_bytes: 0,
                            aborted: false,
                        },
                    );
                }
            }

            HubToNodeFrame::HttpReqChunk {
                req_id,
                data_base64,
            } => {
                let Ok(bytes) = BASE64_STANDARD.decode(data_base64.as_bytes()) else {
                    return;
                };
                let overflow = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(entry) = st.incoming_http.get_mut(&req_id) else {
                        return;
                    };
                    if entry.aborted {
                        return;
                    }
                    entry.total_bytes = entry.total_bytes.saturating_add(bytes.len());
                    if entry.total_bytes > MAX_TUNNEL_BODY_BYTES {
                        entry.aborted = true;
                        st.incoming_http.remove(&req_id);
                        true
                    } else {
                        entry.chunks.push(bytes);
                        false
                    }
                };
                if overflow {
                    self.send_frame(&NodeToHubFrame::HttpResHead {
                        req_id: req_id.clone(),
                        status: 413,
                        headers: vec![(
                            "content-type".to_string(),
                            "application/json; charset=utf-8".to_string(),
                        )],
                    });
                    let payload = json!({
                        "error": {
                            "code": "payload_too_large",
                            "message": "请求体超过隧道大小上限",
                        }
                    })
                    .to_string();
                    self.send_frame(&NodeToHubFrame::HttpResChunk {
                        req_id: req_id.clone(),
                        data_base64: BASE64_STANDARD.encode(payload.as_bytes()),
                    });
                    self.send_frame(&NodeToHubFrame::HttpResEnd {
                        req_id,
                        error: None,
                    });
                }
            }

            HubToNodeFrame::HttpReqEnd { req_id } => {
                let entry = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.incoming_http.remove(&req_id)
                };
                let Some(entry) = entry else {
                    return;
                };
                if entry.aborted {
                    return;
                }
                let mut body = Vec::with_capacity(entry.total_bytes);
                for chunk in entry.chunks {
                    body.extend_from_slice(&chunk);
                }
                self.spawn_execute_http(
                    entry.req_id,
                    entry.method,
                    entry.path,
                    entry.headers,
                    Some(body),
                    entry.is_local,
                    entry.preview_port,
                    entry.preview_task_id,
                );
            }

            HubToNodeFrame::HttpReqAbort { req_id } => {
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.incoming_http.remove(&req_id);
                st.aborted_requests.insert(req_id);
            }

            HubToNodeFrame::StreamOpen { stream_id, payload } => match payload {
                StreamOpenPayload::PreviewWs {
                    port,
                    task_id,
                    path,
                    protocols,
                } => {
                    let Some(opener) = self.inner.options.open_preview_ws.clone() else {
                        self.send_frame(&NodeToHubFrame::StreamClose {
                            stream_id,
                            code: Some(1008),
                            reason: Some("preview ws unsupported".to_string()),
                        });
                        return;
                    };

                    let opened_sent = Arc::new(AtomicBool::new(false));
                    let send_opened = {
                        let client = Arc::clone(self);
                        let sid = stream_id.clone();
                        let flag = Arc::clone(&opened_sent);
                        Arc::new(move |protocol: Option<String>| {
                            if flag.swap(true, Ordering::SeqCst) {
                                return;
                            }
                            client.send_frame(&NodeToHubFrame::StreamOpened {
                                stream_id: sid.clone(),
                                protocol,
                            });
                        })
                    };

                    let on_open = Arc::clone(&send_opened);
                    let on_message = {
                        let client = Arc::clone(self);
                        let sid = stream_id.clone();
                        let notify = Arc::clone(&send_opened);
                        Arc::new(move |text: String| {
                            notify(None);
                            client.send_frame(&NodeToHubFrame::StreamData {
                                stream_id: sid.clone(),
                                text: Some(text),
                                data_base64: None,
                            });
                        })
                    };
                    let on_binary = {
                        let client = Arc::clone(self);
                        let sid = stream_id.clone();
                        let notify = Arc::clone(&send_opened);
                        Arc::new(move |bytes: Vec<u8>| {
                            notify(None);
                            client.send_frame(&NodeToHubFrame::StreamData {
                                stream_id: sid.clone(),
                                text: None,
                                data_base64: Some(BASE64_STANDARD.encode(&bytes)),
                            });
                        })
                    };
                    let on_close = {
                        let client = Arc::clone(self);
                        let sid = stream_id.clone();
                        Arc::new(move |code: Option<u16>, reason: Option<String>| {
                            {
                                let mut st =
                                    client.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                                st.active_streams.remove(&sid);
                            }
                            client.send_frame(&NodeToHubFrame::StreamClose {
                                stream_id: sid.clone(),
                                code,
                                reason,
                            });
                        })
                    };

                    let handle = opener(
                        port,
                        &path,
                        protocols,
                        NodePreviewWsCallbacks {
                            on_open,
                            on_message,
                            on_binary,
                            on_close,
                        },
                        task_id,
                    );

                    match handle {
                        Some(h) => {
                            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                            st.active_streams.insert(
                                stream_id,
                                ActiveStreamEntry {
                                    kind: ClientStreamKind::PreviewWs,
                                    handle: h,
                                },
                            );
                        }
                        None => {
                            self.send_frame(&NodeToHubFrame::StreamClose {
                                stream_id,
                                code: Some(1008),
                                reason: Some("preview not active".to_string()),
                            });
                        }
                    }
                }

                StreamOpenPayload::Terminal { term_id, cursor } => {
                    let Some(opener) = self.inner.options.open_terminal.clone() else {
                        self.send_frame(&NodeToHubFrame::StreamClose {
                            stream_id,
                            code: Some(1008),
                            reason: Some("unsupported stream".to_string()),
                        });
                        return;
                    };

                    let closed_sync = Arc::new(AtomicBool::new(false));
                    let on_message = {
                        let client = Arc::clone(self);
                        let sid = stream_id.clone();
                        Arc::new(move |text: String| {
                            client.send_frame(&NodeToHubFrame::StreamData {
                                stream_id: sid.clone(),
                                text: Some(text),
                                data_base64: None,
                            });
                        })
                    };
                    let on_close = {
                        let client = Arc::clone(self);
                        let sid = stream_id.clone();
                        let flag = Arc::clone(&closed_sync);
                        Arc::new(move |code: Option<u16>, reason: Option<String>| {
                            flag.store(true, Ordering::SeqCst);
                            {
                                let mut st =
                                    client.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                                st.active_streams.remove(&sid);
                            }
                            client.send_frame(&NodeToHubFrame::StreamClose {
                                stream_id: sid.clone(),
                                code,
                                reason,
                            });
                        })
                    };

                    let handle = opener(
                        &term_id,
                        cursor,
                        NodeTerminalCallbacks {
                            on_message,
                            on_close,
                        },
                    );

                    if closed_sync.load(Ordering::SeqCst) {
                        return;
                    }
                    let Some(h) = handle else {
                        self.send_frame(&NodeToHubFrame::StreamClose {
                            stream_id,
                            code: Some(1008),
                            reason: Some("terminal not found".to_string()),
                        });
                        return;
                    };
                    {
                        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.active_streams.insert(
                            stream_id.clone(),
                            ActiveStreamEntry {
                                kind: ClientStreamKind::Terminal,
                                handle: h,
                            },
                        );
                    }
                    self.send_frame(&NodeToHubFrame::StreamOpened {
                        stream_id,
                        protocol: None,
                    });
                }
            },

            HubToNodeFrame::StreamData {
                stream_id,
                text,
                data_base64,
            } => {
                let (write_fn, write_bin_fn) = {
                    let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(entry) = st.active_streams.get(&stream_id) else {
                        return;
                    };
                    (
                        Arc::clone(&entry.handle.write),
                        entry.handle.write_binary.clone(),
                    )
                };
                if let Some(b64) = data_base64 {
                    if let Some(wb) = write_bin_fn {
                        if let Ok(bytes) = BASE64_STANDARD.decode(b64.as_bytes()) {
                            wb(bytes);
                        }
                        return;
                    }
                    if let Some(t) = text {
                        write_fn(t);
                        return;
                    }
                    if let Ok(bytes) = BASE64_STANDARD.decode(b64.as_bytes()) {
                        write_fn(String::from_utf8_lossy(&bytes).into_owned());
                    }
                    return;
                }
                if let Some(t) = text {
                    write_fn(t);
                }
            }

            HubToNodeFrame::StreamClose { stream_id, .. } => {
                let entry = {
                    let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.active_streams.remove(&stream_id)
                };
                if let Some(entry) = entry {
                    entry.handle.close();
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_execute_http(
        self: &Arc<Self>,
        req_id: String,
        method: String,
        req_path: String,
        headers: Vec<(String, String)>,
        body: Option<Vec<u8>>,
        is_local: bool,
        preview_port: Option<u16>,
        preview_task_id: Option<String>,
    ) {
        let client = Arc::clone(self);
        tokio::spawn(async move {
            if client.take_aborted(&req_id) {
                return;
            }
            let normalized_path = if req_path.starts_with('/') {
                req_path
            } else {
                format!("/{req_path}")
            };
            let upper_method = method.to_ascii_uppercase();
            let req_body = match body {
                Some(b) if upper_method != "GET" && upper_method != "HEAD" => {
                    TunnelHttpBody::from_bytes(b)
                }
                _ => TunnelHttpBody::Empty,
            };
            let req = TunnelHttpRequest {
                method: upper_method,
                path: normalized_path.clone(),
                headers,
                body: req_body,
            };

            let res = if let Some(port) = preview_port {
                if let Some(handler) = &client.inner.options.handle_preview_http {
                    handler(port, req, normalized_path, preview_task_id).await
                } else {
                    TunnelHttpResponse::from_text(501, "Preview proxy unsupported")
                }
            } else {
                (client.inner.options.handle_http)(req, NodeHttpContext { is_local }).await
            };

            if client.take_aborted(&req_id) {
                return;
            }

            client.send_frame(&NodeToHubFrame::HttpResHead {
                req_id: req_id.clone(),
                status: res.status,
                headers: res.headers,
            });

            match res.body {
                TunnelHttpBody::Empty => {}
                TunnelHttpBody::Bytes(bytes) => {
                    for chunk in bytes.chunks(CHUNK_SIZE_BYTES) {
                        if client.take_aborted(&req_id) {
                            return;
                        }
                        client.send_frame(&NodeToHubFrame::HttpResChunk {
                            req_id: req_id.clone(),
                            data_base64: BASE64_STANDARD.encode(chunk),
                        });
                    }
                }
                TunnelHttpBody::Stream(mut rx) => {
                    while let Some(item) = rx.recv().await {
                        if client.take_aborted(&req_id) {
                            return;
                        }
                        match item {
                            Ok(bytes) => {
                                if bytes.is_empty() {
                                    continue;
                                }
                                for chunk in bytes.chunks(CHUNK_SIZE_BYTES) {
                                    if client.take_aborted(&req_id) {
                                        return;
                                    }
                                    client.send_frame(&NodeToHubFrame::HttpResChunk {
                                        req_id: req_id.clone(),
                                        data_base64: BASE64_STANDARD.encode(chunk),
                                    });
                                }
                            }
                            Err(err) => {
                                client.send_frame(&NodeToHubFrame::HttpResEnd {
                                    req_id,
                                    error: Some(err.message),
                                });
                                return;
                            }
                        }
                    }
                }
            }

            client.send_frame(&NodeToHubFrame::HttpResEnd {
                req_id,
                error: None,
            });
        });
    }

    fn take_aborted(&self, req_id: &str) -> bool {
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.aborted_requests.remove(req_id)
    }
}

impl Drop for NodeTunnelClient {
    fn drop(&mut self) {
        self.stop();
    }
}
