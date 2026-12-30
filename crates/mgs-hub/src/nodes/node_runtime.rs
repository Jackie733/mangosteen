//! Outbound node runtime transport lifecycle, `node_export` integration, local HTTP dispatch,
//! preview HTTP/WS SSRF-guarded proxying, and remote PTY terminal stream attachment.
//!
//! Mirrors `src/hub/nodes/node_runtime.ts` with 100% security and behavioral parity.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use mgs_core::node_export::{
    NodeClientConfigLike, NodeExportValidationResult, is_insecure_non_loopback_url,
    read_node_export_config, validate_node_export_against_client,
};
use mgs_core::runtime_lease::{
    RUNTIME_PROTOCOL_VERSION, RuntimeCapabilitiesOptions, build_runtime_capabilities,
};
use mgs_protocol::{GENERAL_WORKSPACE_ID, MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use reqwest::redirect::Policy as RedirectPolicy;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};
use url::Url;

use crate::preview::PreviewManager;
use crate::registry::{read_hub_config_in_hub, resolve_hub_dir};
use crate::terminal::{TerminalEvent, TerminalManager, TerminalSubscription};

use super::node_registry::read_node_client_config;
use super::node_tunnel_client::{
    BoxHttpFuture, ClientStreamKind, NodeClientStatus, NodeHttpContext, NodePreviewWsCallbacks,
    NodeSnapshotFn, NodeStatusChangeCallback, NodeTerminalCallbacks, NodeTerminalStreamHandle,
    NodeTunnelClient, NodeTunnelClientOptions,
};
use super::types::{
    LOCAL_NODE_ID, NodeExportStatus, TunnelHttpRequest, TunnelHttpResponse, parse_scoped_project_id,
};

pub const STRUCTURAL_SNAPSHOT_EVENTS: &[&str] = &[
    "hub.updated",
    "project.updated",
    "run.started",
    "run.ended",
    "elicitation.pending",
    "elicitation.resolved",
    "task.updated",
    "task.deleted",
];

static NODE_TERMINAL_HTTP_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/tasks/[^/]+/terminals(?:/.*)?$").expect("valid terminal path regex")
});

pub fn is_node_terminal_http_path(pathname: &str) -> bool {
    NODE_TERMINAL_HTTP_PATH_RE.is_match(pathname)
}

pub fn is_structural_snapshot_event(event: &Value) -> bool {
    event
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|t| STRUCTURAL_SNAPSHOT_EVENTS.contains(&t))
}

fn record_has_remote_node_marker(obj: &serde_json::Map<String, Value>) -> bool {
    if let Some(nid) = obj.get("nodeId").and_then(Value::as_str)
        && !nid.is_empty()
        && nid != LOCAL_NODE_ID
    {
        return true;
    }
    if let Some(pid) = obj.get("projectId").and_then(Value::as_str)
        && !pid.is_empty()
        && parse_scoped_project_id(pid).is_remote
    {
        return true;
    }
    false
}

fn record_has_general_workspace_marker(
    obj: &serde_json::Map<String, Value>,
    is_general_root: &dyn Fn(&str) -> bool,
) -> bool {
    if obj.get("projectId").and_then(Value::as_str) == Some(GENERAL_WORKSPACE_ID) {
        return true;
    }
    if let Some(root) = obj.get("root").and_then(Value::as_str)
        && !root.is_empty()
        && is_general_root(root)
    {
        return true;
    }
    false
}

/// Shared filter for outbound node-export event bus subscriptions:
/// forwards ONLY local events for registered projects/hub metadata, excluding remote echoes,
/// the local `__general__` workspace, purely local UI/channel events, and unregistered roots.
/// Mirrors `buildOutboundNodeEventFilter` in `src/hub/nodes/node_runtime.ts`.
pub fn should_export_outbound_node_event(
    event: &Value,
    is_remote_source: bool,
    is_general_root: impl Fn(&str) -> bool,
) -> bool {
    if is_remote_source {
        return false;
    }
    let Some(obj) = event.as_object() else {
        return false;
    };

    if record_has_remote_node_marker(obj) {
        return false;
    }
    if let Some(run) = obj.get("run").and_then(Value::as_object)
        && record_has_remote_node_marker(run)
    {
        return false;
    }
    if let Some(item) = obj.get("item").and_then(Value::as_object)
        && record_has_remote_node_marker(item)
    {
        return false;
    }

    if record_has_general_workspace_marker(obj, &is_general_root) {
        return false;
    }
    if let Some(run) = obj.get("run").and_then(Value::as_object)
        && record_has_general_workspace_marker(run, &is_general_root)
    {
        return false;
    }
    if let Some(item) = obj.get("item").and_then(Value::as_object)
        && record_has_general_workspace_marker(item, &is_general_root)
    {
        return false;
    }

    let event_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    if event_type == "web.reloaded" || event_type == "channel.updated" {
        return false;
    }
    if event_type == "hub.updated"
        && obj.get("reason").and_then(Value::as_str) == Some("node_export.updated")
    {
        return false;
    }
    if obj
        .get("root")
        .and_then(Value::as_str)
        .is_some_and(|r| !r.is_empty())
        && obj.get("projectId").and_then(Value::as_str).is_none()
    {
        return false;
    }

    true
}

/// Resolution result for `node_export.json` + `node_client.json` validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeExportConnectionPlan {
    Disabled,
    Invalid {
        status: NodeExportStatus,
    },
    Ready {
        hub_url: String,
        node_id: String,
        token: String,
        insecure_non_loopback: bool,
    },
}

/// Validates `<hubDir>/node_export.json` against `<hubDir>/node_client.json`
/// using `mgs_core::node_export`.
pub fn resolve_node_export_connection(hub_dir: Option<&Path>) -> NodeExportConnectionPlan {
    let export_cfg = match read_node_export_config(hub_dir) {
        Ok(Some(cfg)) => cfg,
        Ok(None) => return NodeExportConnectionPlan::Disabled,
        Err(err) => {
            return NodeExportConnectionPlan::Invalid {
                status: NodeExportStatus {
                    enabled: true,
                    connected: false,
                    node_id: None,
                    hub_url: None,
                    error: Some(err.message),
                },
            };
        }
    };

    let client_cfg = match read_node_client_config(hub_dir) {
        Ok(cfg) => cfg,
        Err(err) => {
            return NodeExportConnectionPlan::Invalid {
                status: NodeExportStatus {
                    enabled: true,
                    connected: false,
                    node_id: Some(export_cfg.node_id),
                    hub_url: Some(export_cfg.hub_url),
                    error: Some(err.message),
                },
            };
        }
    };

    let client_like = client_cfg.as_ref().map(|c| NodeClientConfigLike {
        hub_url: c.hub_url.clone(),
        node_id: c.node_id.clone(),
        token: Some(c.token.clone()),
    });

    match validate_node_export_against_client(&export_cfg, client_like.as_ref()) {
        NodeExportValidationResult::Ok { hub_url, node_id } => {
            let token = client_cfg.map(|c| c.token).unwrap_or_default();
            let insecure_non_loopback = is_insecure_non_loopback_url(&hub_url);
            NodeExportConnectionPlan::Ready {
                hub_url,
                node_id,
                token,
                insecure_non_loopback,
            }
        }
        NodeExportValidationResult::Err { message, .. } => NodeExportConnectionPlan::Invalid {
            status: NodeExportStatus {
                enabled: true,
                connected: false,
                node_id: Some(export_cfg.node_id),
                hub_url: Some(export_cfg.hub_url),
                error: Some(message),
            },
        },
    }
}

/// Clean trait for dispatching tunneled HTTP requests to the local Hub Runtime.
pub trait NodeLocalHttpDispatcher: Send + Sync {
    fn dispatch(
        &self,
        req: TunnelHttpRequest,
        ctx: NodeHttpContext,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<TunnelHttpResponse>> + Send>>;
}

/// Closure-backed `NodeLocalHttpDispatcher` for in-process servers and tests.
pub struct FnHttpDispatcher<F> {
    handler: Arc<F>,
}

impl<F> FnHttpDispatcher<F>
where
    F: Fn(
            TunnelHttpRequest,
            NodeHttpContext,
        ) -> Pin<Box<dyn Future<Output = MangosteenResult<TunnelHttpResponse>> + Send>>
        + Send
        + Sync
        + 'static,
{
    pub fn new(handler: F) -> Arc<Self> {
        Arc::new(Self {
            handler: Arc::new(handler),
        })
    }
}

impl<F> NodeLocalHttpDispatcher for FnHttpDispatcher<F>
where
    F: Fn(
            TunnelHttpRequest,
            NodeHttpContext,
        ) -> Pin<Box<dyn Future<Output = MangosteenResult<TunnelHttpResponse>> + Send>>
        + Send
        + Sync
        + 'static,
{
    fn dispatch(
        &self,
        req: TunnelHttpRequest,
        ctx: NodeHttpContext,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<TunnelHttpResponse>> + Send>> {
        (self.handler)(req, ctx)
    }
}

/// Loopback HTTP dispatcher forwarding tunneled API calls to a local loopback Runtime
/// (`http://127.0.0.1:<port>` or `http://[::1]:<port>`) via `reqwest`.
pub struct LoopbackHttpDispatcher {
    base_url: String,
    client: reqwest::Client,
}

impl LoopbackHttpDispatcher {
    pub fn new(loopback_base_url: impl Into<String>) -> MangosteenResult<Arc<Self>> {
        let raw = loopback_base_url.into();
        let parsed = Url::parse(raw.trim()).map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("无效的本地回环地址: {raw}"),
            )
        })?;
        let host = parsed.host_str().unwrap_or("");
        let is_loopback = matches!(
            host.trim_start_matches('[').trim_end_matches(']'),
            "127.0.0.1" | "localhost" | "::1"
        ) || host.starts_with("127.");
        if !is_loopback || (parsed.scheme() != "http" && parsed.scheme() != "https") {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Forbidden,
                format!("拒绝非回环本地分发目标: {raw}"),
            ));
        }
        let client = reqwest::Client::builder()
            .redirect(RedirectPolicy::none())
            .build()
            .map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("初始化本地 HTTP 客户端失败: {err}"),
                )
            })?;
        Ok(Arc::new(Self {
            base_url: parsed.origin().ascii_serialization(),
            client,
        }))
    }
}

impl NodeLocalHttpDispatcher for LoopbackHttpDispatcher {
    fn dispatch(
        &self,
        req: TunnelHttpRequest,
        ctx: NodeHttpContext,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<TunnelHttpResponse>> + Send>> {
        let client = self.client.clone();
        let base_url = self.base_url.clone();
        Box::pin(async move {
            let path = if req.path.starts_with('/') {
                req.path
            } else {
                format!("/{}", req.path)
            };
            let url = format!("{base_url}{path}");
            let method = reqwest::Method::from_bytes(req.method.as_bytes()).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("无效 HTTP 方法 {}: {err}", req.method),
                )
            })?;

            let mut builder = client.request(method.clone(), &url);
            for (k, v) in &req.headers {
                let lower = k.to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "host" | "connection" | "content-length" | "transfer-encoding"
                ) {
                    continue;
                }
                builder = builder.header(k.as_str(), v.as_str());
            }
            if !ctx.is_local {
                builder = builder.header("x-mangosteen-tunnel-remote", "1");
            }
            if method != reqwest::Method::GET && method != reqwest::Method::HEAD {
                let bytes = req.body.collect_bytes().await?;
                if !bytes.is_empty() {
                    builder = builder.body(bytes);
                }
            }

            let upstream = builder.send().await.map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("本地回环请求失败: {err}"),
                )
            })?;
            let status = upstream.status().as_u16();
            let headers: Vec<(String, String)> = upstream
                .headers()
                .iter()
                .filter_map(|(k, v)| {
                    v.to_str()
                        .ok()
                        .map(|val| (k.as_str().to_string(), val.to_string()))
                })
                .collect();

            let (tx, rx) = mpsc::channel(64);
            tokio::spawn(async move {
                let mut stream = upstream.bytes_stream();
                while let Some(item) = stream.next().await {
                    match item {
                        Ok(chunk) => {
                            if tx.send(Ok(chunk.to_vec())).await.is_err() {
                                break;
                            }
                        }
                        Err(err) => {
                            let _ = tx
                                .send(Err(MangosteenError::new(
                                    MangosteenErrorCode::ExecutionFailed,
                                    err.to_string(),
                                )))
                                .await;
                            break;
                        }
                    }
                }
            });

            Ok(TunnelHttpResponse::from_stream(status, headers, rx))
        })
    }
}

pub type EventUnsubscribe = Box<dyn FnOnce() + Send>;
pub type SubscribeEventsFn =
    Arc<dyn Fn(Arc<dyn Fn(Value) + Send + Sync>) -> EventUnsubscribe + Send + Sync>;

pub struct AttachNodeTransportOptions {
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
    pub runtime_id: String,
    pub hub_dir: Option<PathBuf>,
    /// `true` when attached to a full local TCP Runtime (`startMangosteenServer`):
    /// enforces strict non-local tunnel boundary (`is_local: false`).
    /// `false` for legacy headless node deployments. Defaults to `true`.
    pub attached_mode: bool,
    pub preview_manager: Arc<PreviewManager>,
    pub terminal_manager: Arc<TerminalManager>,
    pub http_dispatcher: Arc<dyn NodeLocalHttpDispatcher>,
    pub get_snapshot: NodeSnapshotFn,
    pub subscribe_events: Option<SubscribeEventsFn>,
    pub version: String,
    pub commit: Option<String>,
    pub protocol_version: Option<u32>,
    pub capabilities: Option<Vec<String>>,
    pub base_reconnect_ms: Option<u64>,
    pub max_reconnect_ms: Option<u64>,
    pub on_status_change: Option<NodeStatusChangeCallback>,
}

pub struct AttachedNodeTransportHandle {
    node_id: String,
    hub_url: String,
    client: Arc<NodeTunnelClient>,
    stopped: Arc<AtomicBool>,
    unsub_events: Arc<Mutex<Option<EventUnsubscribe>>>,
}

impl AttachedNodeTransportHandle {
    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn hub_url(&self) -> &str {
        &self.hub_url
    }

    pub fn get_status(&self) -> NodeClientStatus {
        self.client.get_status()
    }

    pub async fn wait_until_connected(&self, timeout: Duration) -> MangosteenResult<()> {
        self.client.wait_until_connected(timeout).await
    }

    pub fn close_remote_terminal_streams(&self, reason: Option<&str>) {
        self.client.close_streams_by_kind(
            ClientStreamKind::Terminal,
            4003,
            reason.unwrap_or("remote terminal disabled"),
        );
    }

    pub fn schedule_snapshot_push(&self, delay_ms: u64) {
        self.client.schedule_snapshot_push(delay_ms);
    }

    pub fn send_event(&self, event: Value) {
        self.client.send_event(event);
    }

    pub fn stop(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(unsub) = self
            .unsub_events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            unsub();
        }
        self.client.stop();
    }
}

impl Drop for AttachedNodeTransportHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

fn format_host_authority(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn rewrite_loopback_location_header(location: &str, port: u16) -> Option<String> {
    let loc_url = Url::parse(location).ok()?;
    let host = loc_url.host_str()?;
    let is_loopback = matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1");
    if is_loopback && loc_url.port() == Some(port) {
        let mut relative = loc_url.path().to_string();
        if let Some(q) = loc_url.query() {
            relative.push('?');
            relative.push_str(q);
        }
        if let Some(f) = loc_url.fragment() {
            relative.push('#');
            relative.push_str(f);
        }
        return Some(relative);
    }
    None
}

fn extract_pathname(req_path: &str) -> &str {
    match req_path.find('?') {
        Some(idx) => &req_path[..idx],
        None => req_path,
    }
}

/// Attaches an outbound WebSocket node transport to an existing Runtime without taking
/// ownership of execution resources (`PreviewManager`, `TerminalManager`, watchers).
/// Stopping or losing the upstream connection tears down ONLY tunnel streams and the
/// event bus subscription; local runs, PTYs, and previews keep running undisturbed.
pub fn attach_node_transport(options: AttachNodeTransportOptions) -> AttachedNodeTransportHandle {
    let attached_mode = options.attached_mode;
    let hub_dir = options.hub_dir.unwrap_or_else(resolve_hub_dir);
    let protocol_version = options.protocol_version.unwrap_or(RUNTIME_PROTOCOL_VERSION);
    let capabilities = options.capabilities.unwrap_or_else(|| {
        build_runtime_capabilities(Some(&RuntimeCapabilitiesOptions {
            scope_local: true,
            attached_runtime: Some(attached_mode),
            automations: false,
        }))
    });

    let stopped = Arc::new(AtomicBool::new(false));
    let unsub_events: Arc<Mutex<Option<EventUnsubscribe>>> = Arc::new(Mutex::new(None));
    let client_slot: Arc<Mutex<Option<std::sync::Weak<NodeTunnelClient>>>> =
        Arc::new(Mutex::new(None));

    // HTTP API handler with strict attached-mode locality and terminal guard.
    let http_dispatcher = Arc::clone(&options.http_dispatcher);
    let hub_dir_http = hub_dir.clone();
    let handle_http = Arc::new(
        move |req: TunnelHttpRequest, ctx: NodeHttpContext| -> BoxHttpFuture {
            let dispatcher = Arc::clone(&http_dispatcher);
            let hdir = hub_dir_http.clone();
            Box::pin(async move {
                // In attached mode, ALL tunnel requests are strictly non-local — NEVER trust
                // forwarded `isLocal` even over SSH loopback forwarding.
                let effective_is_local = if attached_mode { false } else { ctx.is_local };
                let pathname = extract_pathname(&req.path);
                if !effective_is_local && is_node_terminal_http_path(pathname) {
                    let allow_remote = read_hub_config_in_hub(&hdir)
                        .terminal
                        .and_then(|t| t.allow_remote)
                        == Some(true);
                    if !allow_remote {
                        return TunnelHttpResponse::from_json(
                            403,
                            &json!({
                                "error": {
                                    "code": "forbidden",
                                    "message": "远程终端默认关闭；如需在局域网或远端使用，请在本机全局设置中显式开启远程终端",
                                }
                            }),
                        );
                    }
                }
                match dispatcher
                    .dispatch(
                        req,
                        NodeHttpContext {
                            is_local: effective_is_local,
                        },
                    )
                    .await
                {
                    Ok(res) => res,
                    Err(err) => {
                        let status = err.http_status();
                        TunnelHttpResponse::from_json(status, &json!({ "error": err }))
                    }
                }
            })
        },
    );

    // Preview HTTP handler with anti-SSRF active-port check & loopback Location rewrite.
    let preview_http_client = reqwest::Client::builder()
        .redirect(RedirectPolicy::none())
        .build()
        .expect("build preview reqwest client");
    let preview_mgr_http = Arc::clone(&options.preview_manager);
    let handle_preview_http = Arc::new(
        move |port: u16,
              req: TunnelHttpRequest,
              req_path: String,
              task_id: Option<String>|
              -> BoxHttpFuture {
            let preview_mgr = Arc::clone(&preview_mgr_http);
            let http_client = preview_http_client.clone();
            Box::pin(async move {
                let Some(active_target) = preview_mgr.touch_active_port(port, task_id.as_deref())
                else {
                    return TunnelHttpResponse::from_text(
                        502,
                        "Preview server is not running on this port",
                    );
                };
                let host_authority = format_host_authority(&active_target.host, port);
                let upstream_url = format!("http://{host_authority}{req_path}");
                let Ok(method) = reqwest::Method::from_bytes(req.method.as_bytes()) else {
                    return TunnelHttpResponse::from_text(400, "Invalid HTTP method");
                };
                let mut builder = http_client.request(method.clone(), &upstream_url);
                for (k, v) in &req.headers {
                    let lower = k.to_ascii_lowercase();
                    if matches!(
                        lower.as_str(),
                        "host" | "connection" | "content-length" | "transfer-encoding"
                    ) {
                        continue;
                    }
                    builder = builder.header(k.as_str(), v.as_str());
                }
                builder = builder.header("host", host_authority.as_str());

                if method != reqwest::Method::GET && method != reqwest::Method::HEAD {
                    match req.body.collect_bytes().await {
                        Ok(bytes) if !bytes.is_empty() => {
                            builder = builder.body(bytes);
                        }
                        Ok(_) => {}
                        Err(err) => {
                            return TunnelHttpResponse::from_text(
                                502,
                                format!("远端沙箱预览连接失败：{}", err.message),
                            );
                        }
                    }
                }

                match builder.send().await {
                    Ok(upstream_res) => {
                        let status = upstream_res.status().as_u16();
                        let mut res_headers = Vec::new();
                        for (k, v) in upstream_res.headers() {
                            let Ok(val_str) = v.to_str() else {
                                continue;
                            };
                            if k.as_str().eq_ignore_ascii_case("location")
                                && let Some(rewritten) =
                                    rewrite_loopback_location_header(val_str, port)
                            {
                                res_headers.push((k.as_str().to_string(), rewritten));
                                continue;
                            }
                            res_headers.push((k.as_str().to_string(), val_str.to_string()));
                        }

                        let (tx, rx) = mpsc::channel(64);
                        tokio::spawn(async move {
                            let mut stream = upstream_res.bytes_stream();
                            while let Some(item) = stream.next().await {
                                match item {
                                    Ok(bytes) => {
                                        if tx.send(Ok(bytes.to_vec())).await.is_err() {
                                            break;
                                        }
                                    }
                                    Err(err) => {
                                        let _ = tx
                                            .send(Err(MangosteenError::new(
                                                MangosteenErrorCode::NodeUnreachable,
                                                err.to_string(),
                                            )))
                                            .await;
                                        break;
                                    }
                                }
                            }
                        });

                        TunnelHttpResponse::from_stream(status, res_headers, rx)
                    }
                    Err(err) => {
                        TunnelHttpResponse::from_text(502, format!("远端沙箱预览连接失败：{err}"))
                    }
                }
            })
        },
    );

    // Preview WS opener with anti-SSRF active-port check.
    let preview_mgr_ws = Arc::clone(&options.preview_manager);
    let open_preview_ws = Arc::new(
        move |port: u16,
              req_path: &str,
              protocols: Option<Vec<String>>,
              callbacks: NodePreviewWsCallbacks,
              task_id: Option<String>|
              -> Option<NodeTerminalStreamHandle> {
            let active_target = preview_mgr_ws.touch_active_port(port, task_id.as_deref())?;
            let host_authority = format_host_authority(&active_target.host, port);
            let normalized = if req_path.starts_with('/') {
                req_path.to_string()
            } else {
                format!("/{req_path}")
            };
            let upstream_url = format!("ws://{host_authority}{normalized}");
            let mut request = upstream_url.into_client_request().ok()?;
            if let Some(protos) = protocols.filter(|p| !p.is_empty())
                && let Ok(val) = HeaderValue::from_str(&protos.join(", "))
            {
                request
                    .headers_mut()
                    .insert(HeaderName::from_static("sec-websocket-protocol"), val);
            }

            enum OutMsg {
                Text(String),
                Binary(Vec<u8>),
                Close,
            }

            let (tx, mut rx) = mpsc::unbounded_channel::<OutMsg>();
            let closed = Arc::new(AtomicBool::new(false));
            let closed_task = Arc::clone(&closed);

            tokio::spawn(async move {
                let (ws_stream, response) = match connect_async(request).await {
                    Ok(pair) => pair,
                    Err(err) => {
                        if !closed_task.swap(true, Ordering::SeqCst) {
                            (callbacks.on_close)(Some(1011), Some(err.to_string()));
                        }
                        return;
                    }
                };
                if closed_task.load(Ordering::SeqCst) {
                    return;
                }
                let negotiated = response
                    .headers()
                    .get("sec-websocket-protocol")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                (callbacks.on_open)(negotiated);

                let (mut ws_sink, mut ws_rx) = ws_stream.split();
                let mut close_code: Option<u16> = Some(1000);
                let mut close_reason = String::new();

                loop {
                    tokio::select! {
                        out = rx.recv() => {
                            match out {
                                Some(OutMsg::Text(text)) => {
                                    if ws_sink.send(Message::Text(text.into())).await.is_err() {
                                        break;
                                    }
                                }
                                Some(OutMsg::Binary(bytes)) => {
                                    if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                                        break;
                                    }
                                }
                                Some(OutMsg::Close) | None => {
                                    let _ = ws_sink.close().await;
                                    break;
                                }
                            }
                        }
                        incoming = ws_rx.next() => {
                            match incoming {
                                Some(Ok(Message::Text(text))) => {
                                    if !closed_task.load(Ordering::SeqCst) {
                                        (callbacks.on_message)(text.to_string());
                                    }
                                }
                                Some(Ok(Message::Binary(bytes))) => {
                                    if !closed_task.load(Ordering::SeqCst) {
                                        (callbacks.on_binary)(bytes.to_vec());
                                    }
                                }
                                Some(Ok(Message::Close(cf))) => {
                                    if let Some(frame) = cf {
                                        close_code = Some(frame.code.into());
                                        close_reason = frame.reason.to_string();
                                    }
                                    break;
                                }
                                Some(Ok(Message::Ping(p))) => {
                                    let _ = ws_sink.send(Message::Pong(p)).await;
                                }
                                Some(Ok(Message::Pong(_) | Message::Frame(_))) => {}
                                Some(Err(_)) | None => {
                                    close_code = Some(1006);
                                    break;
                                }
                            }
                        }
                    }
                }

                if !closed_task.swap(true, Ordering::SeqCst) {
                    (callbacks.on_close)(close_code, Some(close_reason));
                }
            });

            let tx_text = tx.clone();
            let closed_text = Arc::clone(&closed);
            let tx_bin = tx.clone();
            let closed_bin = Arc::clone(&closed);
            let tx_close = tx;
            let closed_close = closed;

            Some(NodeTerminalStreamHandle {
                write: Arc::new(move |text: String| {
                    if !closed_text.load(Ordering::SeqCst) {
                        let _ = tx_text.send(OutMsg::Text(text));
                    }
                }),
                write_binary: Some(Arc::new(move |bytes: Vec<u8>| {
                    if !closed_bin.load(Ordering::SeqCst) {
                        let _ = tx_bin.send(OutMsg::Binary(bytes));
                    }
                })),
                close: Arc::new(move || {
                    if !closed_close.swap(true, Ordering::SeqCst) {
                        let _ = tx_close.send(OutMsg::Close);
                    }
                }),
            })
        },
    );

    // Terminal stream opener enforcing `allowRemote === true` and detaching ONLY listener on close.
    let term_mgr = Arc::clone(&options.terminal_manager);
    let hub_dir_term = hub_dir.clone();
    let open_terminal = Arc::new(
        move |term_id: &str,
              cursor: Option<i64>,
              callbacks: NodeTerminalCallbacks|
              -> Option<NodeTerminalStreamHandle> {
            let allow_remote = read_hub_config_in_hub(&hub_dir_term)
                .terminal
                .and_then(|t| t.allow_remote)
                == Some(true);
            if !allow_remote {
                (callbacks.on_close)(Some(4003), Some("remote terminal disabled".to_string()));
                return None;
            }
            let replayed = term_mgr.replay(term_id, cursor)?;
            let replay_msg = json!({
                "type": "replay",
                "data": replayed.data,
                "cursor": replayed.cursor,
                "truncated": replayed.truncated,
                "status": replayed.info.status,
                "exitCode": replayed.info.exit_code,
                "cols": replayed.info.cols,
                "rows": replayed.info.rows,
            })
            .to_string();
            (callbacks.on_message)(replay_msg);

            let on_msg_sub = Arc::clone(&callbacks.on_message);
            let subscription: TerminalSubscription = term_mgr.subscribe(
                term_id,
                Arc::new(move |event: TerminalEvent| {
                    if let Ok(serialized) = serde_json::to_string(&event) {
                        on_msg_sub(serialized);
                    }
                }),
            );
            let sub_slot = Arc::new(Mutex::new(Some(subscription)));

            let term_mgr_write = Arc::clone(&term_mgr);
            let hub_dir_write = hub_dir_term.clone();
            let tid_write = term_id.to_string();
            let sub_write = Arc::clone(&sub_slot);
            let on_msg_err = Arc::clone(&callbacks.on_message);
            let on_close_write = Arc::clone(&callbacks.on_close);

            let sub_close = Arc::clone(&sub_slot);

            Some(NodeTerminalStreamHandle {
                write: Arc::new(move |raw: String| {
                    let allow = read_hub_config_in_hub(&hub_dir_write)
                        .terminal
                        .and_then(|t| t.allow_remote)
                        == Some(true);
                    if !allow {
                        if let Some(sub) =
                            sub_write.lock().unwrap_or_else(|e| e.into_inner()).take()
                        {
                            sub.unsubscribe();
                        }
                        on_close_write(Some(4003), Some("remote terminal disabled".to_string()));
                        return;
                    }
                    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
                        return;
                    };
                    let msg_type = parsed.get("type").and_then(Value::as_str).unwrap_or("");
                    let res = match msg_type {
                        "input" => {
                            if let Some(data) = parsed.get("data").and_then(Value::as_str) {
                                term_mgr_write.write(&tid_write, data)
                            } else {
                                Ok(())
                            }
                        }
                        "resize" => {
                            let cols = parsed.get("cols").and_then(Value::as_i64).unwrap_or(0);
                            let rows = parsed.get("rows").and_then(Value::as_i64).unwrap_or(0);
                            term_mgr_write.resize(&tid_write, cols, rows)
                        }
                        _ => Ok(()),
                    };
                    if let Err(err) = res {
                        on_msg_err(
                            json!({
                                "type": "error",
                                "message": err.message,
                            })
                            .to_string(),
                        );
                    }
                }),
                write_binary: None,
                close: Arc::new(move || {
                    // Detach ONLY the remote listener; never kill the underlying local PTY session.
                    if let Some(sub) = sub_close.lock().unwrap_or_else(|e| e.into_inner()).take() {
                        sub.unsubscribe();
                    }
                }),
            })
        },
    );

    // Status change hook managing outbound event bus subscription lifecycle.
    let subscribe_events = options.subscribe_events.clone();
    let user_status_cb = options.on_status_change.clone();
    let unsub_hook = Arc::clone(&unsub_events);
    let stopped_hook = Arc::clone(&stopped);
    let client_slot_hook = Arc::clone(&client_slot);

    let on_status_change: NodeStatusChangeCallback =
        Arc::new(move |status: NodeClientStatus, detail: Option<String>| {
            if status == NodeClientStatus::Connected {
                if !stopped_hook.load(Ordering::SeqCst)
                    && let Some(sub_fn) = &subscribe_events
                {
                    let mut guard = unsub_hook.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.is_none()
                        && let Some(weak_client) = client_slot_hook
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .clone()
                    {
                        let unsub = sub_fn(Arc::new(move |ev: Value| {
                            if let Some(client) = weak_client.upgrade() {
                                let is_structural = is_structural_snapshot_event(&ev);
                                client.send_event(ev);
                                if is_structural {
                                    client.schedule_snapshot_push(200);
                                }
                            }
                        }));
                        *guard = Some(unsub);
                    }
                }
            } else if let Some(unsub) = unsub_hook.lock().unwrap_or_else(|e| e.into_inner()).take()
            {
                unsub();
            }

            if let Some(cb) = &user_status_cb {
                cb(status, detail);
            }
        });

    let client = NodeTunnelClient::new(NodeTunnelClientOptions {
        hub_url: options.hub_url.clone(),
        node_id: options.node_id.clone(),
        token: options.token,
        version: options.version,
        commit: options.commit,
        runtime_id: Some(options.runtime_id),
        protocol_version: Some(protocol_version),
        capabilities: Some(capabilities),
        base_reconnect_ms: options.base_reconnect_ms,
        max_reconnect_ms: options.max_reconnect_ms,
        get_snapshot: options.get_snapshot,
        handle_http,
        handle_preview_http: Some(handle_preview_http),
        open_terminal: Some(open_terminal),
        open_preview_ws: Some(open_preview_ws),
        on_status_change: Some(on_status_change),
    });

    *client_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::downgrade(&client));
    client.start();

    AttachedNodeTransportHandle {
        node_id: options.node_id,
        hub_url: options.hub_url,
        client,
        stopped,
        unsub_events,
    }
}

/// High-level controller integrating `node_export.json` + `node_client.json` validation
/// with `AttachedNodeTransportHandle` status reporting and lifecycle teardown.
pub struct NodeExportController {
    handle: Option<AttachedNodeTransportHandle>,
    initial_status: NodeExportStatus,
    last_error: Arc<Mutex<Option<String>>>,
}

pub struct StartNodeExportOptions {
    pub hub_dir: Option<PathBuf>,
    pub runtime_id: String,
    pub attached_mode: bool,
    pub preview_manager: Arc<PreviewManager>,
    pub terminal_manager: Arc<TerminalManager>,
    pub http_dispatcher: Arc<dyn NodeLocalHttpDispatcher>,
    pub get_snapshot: NodeSnapshotFn,
    pub subscribe_events: Option<SubscribeEventsFn>,
    pub version: String,
    pub commit: Option<String>,
    pub protocol_version: Option<u32>,
    pub capabilities: Option<Vec<String>>,
    pub base_reconnect_ms: Option<u64>,
    pub max_reconnect_ms: Option<u64>,
    pub on_status_change: Option<NodeStatusChangeCallback>,
}

impl NodeExportController {
    pub fn start_if_enabled(options: StartNodeExportOptions) -> Self {
        match resolve_node_export_connection(options.hub_dir.as_deref()) {
            NodeExportConnectionPlan::Disabled => Self {
                handle: None,
                initial_status: NodeExportStatus {
                    enabled: false,
                    connected: false,
                    node_id: None,
                    hub_url: None,
                    error: None,
                },
                last_error: Arc::new(Mutex::new(None)),
            },
            NodeExportConnectionPlan::Invalid { status } => Self {
                handle: None,
                initial_status: status,
                last_error: Arc::new(Mutex::new(None)),
            },
            NodeExportConnectionPlan::Ready {
                hub_url,
                node_id,
                token,
                ..
            } => {
                let last_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
                let err_slot = Arc::clone(&last_error);
                let user_cb = options.on_status_change;
                let wrapped_cb: NodeStatusChangeCallback = Arc::new(move |status, detail| {
                    {
                        let mut guard = err_slot.lock().unwrap_or_else(|e| e.into_inner());
                        match status {
                            NodeClientStatus::Connected => *guard = None,
                            NodeClientStatus::AuthFailed | NodeClientStatus::Reconnecting => {
                                *guard = detail.clone();
                            }
                            NodeClientStatus::Connecting | NodeClientStatus::Stopped => {}
                        }
                    }
                    if let Some(cb) = &user_cb {
                        cb(status, detail);
                    }
                });

                let handle = attach_node_transport(AttachNodeTransportOptions {
                    hub_url: hub_url.clone(),
                    node_id: node_id.clone(),
                    token,
                    runtime_id: options.runtime_id,
                    hub_dir: options.hub_dir,
                    attached_mode: options.attached_mode,
                    preview_manager: options.preview_manager,
                    terminal_manager: options.terminal_manager,
                    http_dispatcher: options.http_dispatcher,
                    get_snapshot: options.get_snapshot,
                    subscribe_events: options.subscribe_events,
                    version: options.version,
                    commit: options.commit,
                    protocol_version: options.protocol_version,
                    capabilities: options.capabilities,
                    base_reconnect_ms: options.base_reconnect_ms,
                    max_reconnect_ms: options.max_reconnect_ms,
                    on_status_change: Some(wrapped_cb),
                });

                Self {
                    handle: Some(handle),
                    initial_status: NodeExportStatus {
                        enabled: true,
                        connected: false,
                        node_id: Some(node_id),
                        hub_url: Some(hub_url),
                        error: None,
                    },
                    last_error,
                }
            }
        }
    }

    pub fn handle(&self) -> Option<&AttachedNodeTransportHandle> {
        self.handle.as_ref()
    }

    pub fn status(&self) -> NodeExportStatus {
        let Some(handle) = &self.handle else {
            return self.initial_status.clone();
        };
        let connected = handle.get_status() == NodeClientStatus::Connected;
        let error = if connected {
            None
        } else {
            self.last_error
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        };
        NodeExportStatus {
            enabled: true,
            connected,
            node_id: Some(handle.node_id().to_string()),
            hub_url: Some(handle.hub_url().to_string()),
            error,
        }
    }

    pub async fn wait_until_connected(&self, timeout: Duration) -> MangosteenResult<()> {
        let Some(handle) = &self.handle else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                self.initial_status
                    .error
                    .clone()
                    .unwrap_or_else(|| "节点共享未启用".to_string()),
            ));
        };
        handle.wait_until_connected(timeout).await
    }

    pub fn stop(&self) {
        if let Some(handle) = &self.handle {
            handle.stop();
        }
    }
}
