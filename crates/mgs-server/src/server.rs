//! Axum HTTP/WebSocket Hub server composition: auth, cross-origin guard, `/ws`, `/ws/node`,
//! `/ws/mobile`, `/ws/terminal`, gzip compression, PR watcher, project watchers, automations,
//! outbound node export, and graceful shutdown.
//!
//! Mirrors `src/server/index.ts` with 100% security, route, and protocol parity.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::body::Body;
use axum::extract::ws::{CloseFrame, Message as AxumWsMessage, WebSocket};
use axum::extract::{ConnectInfo, FromRequestParts, Request, State, WebSocketUpgrade};
use axum::http::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, SET_COOKIE,
    VARY,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use flate2::Compression;
use flate2::write::GzEncoder;
use futures_util::{SinkExt, StreamExt};
use mgs_core::fs::{canonical_root, is_process_alive};
use mgs_core::general_workspace::{
    ensure_general_workspace_initialized_sync_in_hub, general_workspace_root_in_hub,
    is_general_workspace_path_in_hub,
};
use mgs_core::node_export::{
    NodeClientConfigLike, NodeExportValidationResult, read_node_export_config,
    validate_node_export_against_client,
};
use mgs_core::runtime_lease::{
    RuntimeCapabilitiesOptions, build_runtime_capabilities, ensure_runtime_id,
    read_runtime_lock_record,
};
use mgs_hub::automations::ask::{LocalProjectResolver, query_automation_task};
use mgs_hub::automations::gitee::{ReqwestGiteeClient, query_gitee};
use mgs_hub::automations::service::{
    AutomationQueryFn, AutomationQueryResult, AutomationService, AutomationUpdate,
};
use mgs_hub::automations::types::AutomationAction;
use mgs_hub::diagnostics::{append_hub_lifecycle_event_in_hub, lifecycle_payload};
use mgs_hub::executor::types::HubPreferences;
use mgs_hub::executor::{HubExecutor, HubExecutorOptions};
use mgs_hub::nodes::node_registry::read_node_client_config;
use mgs_hub::nodes::node_runtime::{
    AttachNodeTransportOptions, AttachedNodeTransportHandle, FnHttpDispatcher,
    attach_node_transport, should_export_outbound_node_event,
};
use mgs_hub::nodes::node_tunnel_client::NodeClientStatus;
use mgs_hub::nodes::{
    LOCAL_NODE_ID, NodeExportStatus, NodeLiveRunCapabilities, NodeLiveRunSnapshot,
    NodeLiveRunStatus, NodeLocalHttpDispatcher, NodeProjectSnapshot, NodeRuntimeSnapshot,
    NodeTunnelServer, NodeTunnelServerOptions, RemotePreviewProxyManager,
    RemotePreviewProxyOptions, TunnelHttpBody, TunnelOutgoingMessage, TunnelStreamCallbacks,
    parse_scoped_project_id,
};
use mgs_hub::notifications::{
    AttentionNotificationEvent, AttentionNotificationKind, SendWebhookOptions,
    send_webhook_notification,
};
use mgs_hub::pr_watcher::{OwnedGitHubCommandDeps, PrAttentionKind, PrWatcher, PrWatcherOptions};
use mgs_hub::preview::{PreviewManager, PreviewManagerOptions};
use mgs_hub::project_watchers::{ProjectWatchersController, create_project_watchers};
use mgs_hub::registry::{
    RegisterHubProjectOptions, find_hub_project_id_by_root_in_hub,
    is_auto_registrable_project_root, read_daemon_info_in_hub, read_hub_config_in_hub,
    register_hub_project_in_hub, remove_daemon_info_in_hub, resolve_hub_dir,
    write_daemon_info_in_hub,
};
use mgs_hub::self_update::default_runtime_build_metadata;
use mgs_hub::telemetry::summarize_telemetry;
use mgs_hub::terminal::{TerminalEvent, TerminalManager};
use mgs_hub::types::DaemonInfo;
use mgs_protocol::{
    AgentAction, GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME, MangosteenError, MangosteenResult,
    RunStatus,
};
use regex::Regex;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot};
use tokio::task::JoinHandle;
use url::Url;
use uuid::Uuid;

use crate::auth::{
    HubAuthorizationMatcher, SessionVerifier, clear_login_failures, ensure_auth_credentials,
    expired_session_cookie_header, is_cross_origin_request, is_local_request, is_loopback_bind,
    is_secure_request, issue_session_token, login_lock_remaining_ms, parse_allowed_origins,
    record_login_failure, session_cookie_header, verify_login_password,
};
use crate::event_bus::{
    RuntimeEventBus, RuntimeEventBusOptions, RuntimeEventFilter, RuntimeEventScope,
    RuntimeEventSource, create_ui_scope_filter,
};
use crate::feishu_channel::{BuildHubFeishuServiceParams, build_hub_feishu_service};
use crate::hub_api::{FeishuChannelService, HubApiDeps, HubApiHandler, RuntimeRole};
use crate::mobile::{
    BarkFetchFn, MobileAttentionEvent, MobileConnectionSink, MobilePushCategory, MobileSubsystem,
    MobileSubsystemDeps,
};
use crate::project_api::shared::{
    ProjectApiContext, ProjectApiDeps, ProjectApiRequestContext, build_local_project_snapshot,
    error_response, json_response, parse_json_body,
};
use crate::web_assets::WebAssetsService;

const MAX_HTTP_BODY_BYTES: usize = 64 * 1024 * 1024;

static NODE_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/api/nodes/[^/]+(/.*)$").expect("valid node prefix regex"));
static NODE_ID_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/nodes/([a-z0-9][a-z0-9-]{0,31})(/.*)$").expect("valid node id path regex")
});
static TASK_TERMINAL_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/tasks/[^/]+/terminals(?:/.*)?$").expect("valid task terminal regex")
});

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn hub_bind_url(hostname: &str, port: u16) -> String {
    let display = if hostname == "0.0.0.0" {
        "127.0.0.1"
    } else if hostname == "::" || hostname == "[::]" {
        "[::1]"
    } else if hostname.contains(':') && !hostname.starts_with('[') {
        return format!("http://[{hostname}]:{port}");
    } else {
        hostname
    };
    format!("http://{display}:{port}")
}

fn is_terminal_path(pathname: &str) -> bool {
    let mut resolved = pathname;
    for _ in 0..8 {
        if let Some(caps) = NODE_PREFIX_RE.captures(resolved)
            && let Some(inner) = caps.get(1)
        {
            resolved = inner.as_str();
            continue;
        }
        break;
    }
    resolved == "/ws/terminal" || TASK_TERMINAL_PATH_RE.is_match(resolved)
}

/// Single authoritative terminal target-node resolver shared by the remote-terminal security guard,
/// `/ws/terminal` upgrade, and HTTP terminal route dispatch.
/// Returns `None` on malformed or nested `/api/nodes/` paths.
pub fn resolve_terminal_target_node(headers: &HeaderMap, url: &Url) -> Option<String> {
    let pathname = url.path();
    let qp = |key: &str| {
        url.query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
    };
    if pathname == "/ws/terminal" {
        let explicit_node = qp("node")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(n) = explicit_node {
            return Some(n);
        }
        let proj = qp("project").unwrap_or_default();
        return Some(parse_scoped_project_id(proj.trim()).node_id);
    }
    if pathname.starts_with("/api/nodes/") {
        let caps = NODE_ID_PATH_RE.captures(pathname)?;
        let node_id = caps.get(1)?.as_str();
        let inner_path = caps.get(2)?.as_str();
        if inner_path.starts_with("/api/nodes/") {
            return None;
        }
        if node_id != LOCAL_NODE_ID {
            return Some(node_id.to_string());
        }
        let proj = qp("project")
            .or_else(|| {
                headers
                    .get("x-mangosteen-project")
                    .and_then(|v| v.to_str().ok())
                    .map(ToString::to_string)
            })
            .unwrap_or_default();
        return Some(parse_scoped_project_id(proj.trim()).node_id);
    }
    let proj = qp("project")
        .or_else(|| {
            headers
                .get("x-mangosteen-project")
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string)
        })
        .unwrap_or_default();
    Some(parse_scoped_project_id(proj.trim()).node_id)
}

#[derive(Clone)]
pub struct HubServerConfig {
    pub root: PathBuf,
    pub hub_dir: Option<PathBuf>,
    pub port: u16,
    pub hostname: String,
    pub hub_mode: bool,
    pub write_discovery: bool,
    pub web_dist_dir: Option<PathBuf>,
    pub allowed_origins: Option<Vec<String>>,
    pub runtime_id: Option<String>,
    pub instance_nonce: Option<String>,
}

impl HubServerConfig {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            hub_dir: None,
            port: 0,
            hostname: "127.0.0.1".to_string(),
            hub_mode: false,
            write_discovery: false,
            web_dist_dir: None,
            allowed_origins: None,
            runtime_id: None,
            instance_nonce: None,
        }
    }
}

#[derive(Default)]
pub struct HubServerDeps {
    pub executor: Option<HubExecutor>,
    pub github_deps: Option<OwnedGitHubCommandDeps>,
    pub feishu: Option<Arc<dyn FeishuChannelService>>,
    pub bark_fetch_impl: Option<BarkFetchFn>,
}

struct ExportState {
    stopped: bool,
    attempt_gen: u64,
    active_transport: Option<AttachedNodeTransportHandle>,
    active_key: Option<(String, String, String)>,
    enabled: bool,
    node_id: Option<String>,
    hub_url: Option<String>,
    meta_error: Option<String>,
    transport_error: Option<String>,
}

struct LocalProjectResolverImpl {
    hub_dir: PathBuf,
}

impl LocalProjectResolver for LocalProjectResolverImpl {
    fn resolve_local_project_root(&self, project_id: &str) -> Option<PathBuf> {
        read_hub_config_in_hub(&self.hub_dir)
            .projects
            .into_iter()
            .find(|p| p.id == project_id)
            .map(|p| PathBuf::from(p.root))
    }

    fn general_workspace_root(&self) -> PathBuf {
        general_workspace_root_in_hub(&self.hub_dir)
    }
}

struct LocalUiAutomationSocket {
    tx: mpsc::UnboundedSender<AxumWsMessage>,
}

struct RemoteClientTerminalSocket {
    node_id: Option<String>,
    tx: mpsc::UnboundedSender<AxumWsMessage>,
}

pub struct HubServerState {
    hostname: String,
    hub_dir: PathBuf,
    hub_mode: bool,
    default_root: PathBuf,
    bound_port: Arc<AtomicU16>,
    allowed_origins: Vec<String>,
    session_verifier: SessionVerifier,
    event_bus: RuntimeEventBus,
    executor: HubExecutor,
    preview_manager: Arc<PreviewManager>,
    terminal_manager: Arc<TerminalManager>,
    node_tunnel: Option<Arc<NodeTunnelServer>>,
    remote_preview_proxy: Option<Arc<RemotePreviewProxyManager>>,
    automations: Option<AutomationService>,
    feishu: Option<Arc<dyn FeishuChannelService>>,
    hub_api: HubApiHandler,
    mobile: MobileSubsystem,
    web_assets: WebAssetsService,
    watchers: Arc<ProjectWatchersController>,
    pr_watcher: PrWatcher,
    export_state: Arc<Mutex<ExportState>>,
    next_ws_id: AtomicU64,
    local_ui_sockets: Arc<Mutex<HashMap<u64, LocalUiAutomationSocket>>>,
    remote_terminal_sockets: Arc<Mutex<HashMap<u64, RemoteClientTerminalSocket>>>,
    unsub_executor: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    stopped: AtomicBool,
}

impl HubServerState {
    pub fn shutdown_sync(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        {
            let mut ex = self.export_state.lock().unwrap_or_else(|e| e.into_inner());
            ex.stopped = true;
            ex.attempt_gen += 1;
            if let Some(handle) = ex.active_transport.take() {
                handle.stop();
            }
            ex.active_key = None;
            ex.transport_error = None;
        }
        self.mobile.stop();
        if let Some(f) = &self.feishu {
            f.stop();
        }
        if let Some(rpp) = &self.remote_preview_proxy {
            rpp.stop_all();
        }
        if let Some(nt) = &self.node_tunnel {
            nt.stop();
        }
        if let Some(unsub) = self
            .unsub_executor
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            unsub();
        }
        self.pr_watcher.stop();
        if let Some(auto) = &self.automations {
            auto.stop();
        }
        self.preview_manager.stop_all();
        self.terminal_manager.close_all();
        self.watchers.close_all();
        self.event_bus.dispose();
        if self.hub_mode {
            remove_daemon_info_in_hub(&self.hub_dir, Some(std::process::id()));
        }
    }
}

pub struct BuiltHubServer {
    pub router: Router,
    pub state: Arc<HubServerState>,
}

pub struct HubServerHandle {
    pub addr: SocketAddr,
    pub port: u16,
    pub url: String,
    pub root: PathBuf,
    pub state: Arc<HubServerState>,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
}

impl HubServerHandle {
    pub fn stop(&self) {
        self.state.shutdown_sync();
        if let Some(tx) = self
            .shutdown_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(());
        }
    }

    pub async fn wait_for_shutdown(&self) {
        self.state.executor.shutdown_all().await;
        let handle = self
            .join_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(h) = handle {
            let _ = h.await;
        }
    }
}

impl Drop for HubServerHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

fn dispatch_attention_webhook(
    hub_dir: &Path,
    hub_mode: bool,
    ev: &Value,
    remote_node: Option<(&str, Option<&str>)>,
) {
    if ev.get("type").and_then(Value::as_str) != Some("task.attention") {
        return;
    }
    let Some(task_id) = ev.get("taskId").and_then(Value::as_str) else {
        return;
    };
    let Some(title) = ev.get("title").and_then(Value::as_str) else {
        return;
    };
    let cfg = read_hub_config_in_hub(hub_dir);
    let Some(notif) = cfg.notifications.clone() else {
        return;
    };
    if notif.webhook_enabled != Some(true)
        || notif
            .webhook_url
            .as_deref()
            .map(str::trim)
            .is_none_or(str::is_empty)
    {
        return;
    }

    let root_str = ev.get("root").and_then(Value::as_str).unwrap_or("");
    let is_remote = remote_node.is_some_and(|(nid, _)| nid != LOCAL_NODE_ID);
    let is_general_root = !is_remote
        && hub_mode
        && !root_str.is_empty()
        && is_general_workspace_path_in_hub(hub_dir, Path::new(root_str));
    let project = if !is_remote && hub_mode && !root_str.is_empty() && !is_general_root {
        cfg.projects.iter().find(|p| p.root == root_str)
    } else {
        None
    };
    let project_id = ev
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| is_general_root.then(|| GENERAL_WORKSPACE_ID.to_string()))
        .or_else(|| project.map(|p| p.id.clone()));
    let raw_project_name = if is_general_root {
        Some(GENERAL_WORKSPACE_NAME.to_string())
    } else {
        ev.get("projectName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| project.map(|p| p.name.clone()))
    };
    let project_name = if let Some((_, Some(node_name))) = remote_node
        && is_remote
    {
        let tail = raw_project_name
            .or_else(|| project_id.clone())
            .unwrap_or_default();
        Some(format!("[{node_name}] {tail}").trim().to_string())
    } else {
        raw_project_name
    };
    let kind: AttentionNotificationKind = ev
        .get("kind")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or(AttentionNotificationKind::Attention);
    let event = AttentionNotificationEvent {
        kind,
        project_id,
        project_name,
        task_id: task_id.to_string(),
        task_title: ev
            .get("taskTitle")
            .and_then(Value::as_str)
            .unwrap_or(task_id)
            .to_string(),
        title: title.to_string(),
        body: ev
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        at: ev.get("at").and_then(Value::as_i64).unwrap_or_else(now_ms),
    };
    tokio::spawn(async move {
        let _ =
            send_webhook_notification(Some(&notif), &event, SendWebhookOptions::default()).await;
    });
}

fn dispatch_mobile_bark(mobile: &MobileSubsystem, hub_dir: &Path, hub_mode: bool, ev: &Value) {
    let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
    if ev_type == "elicitation.pending"
        && let Some(item) = ev.get("item").and_then(Value::as_object)
        && let Some(task_id) = item.get("taskId").and_then(Value::as_str)
    {
        let pid = item
            .get("projectId")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| {
                if hub_mode {
                    item.get("root")
                        .and_then(Value::as_str)
                        .and_then(|r| find_hub_project_id_by_root_in_hub(hub_dir, r))
                } else {
                    None
                }
            });
        mobile.notify_attention(MobileAttentionEvent {
            category: MobilePushCategory::Approval,
            project_id: pid,
            task_id: task_id.to_string(),
            elicitation_id: item
                .get("elicitationId")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        });
        return;
    }
    if ev_type == "task.attention"
        && let Some(task_id) = ev.get("taskId").and_then(Value::as_str)
    {
        let kind = ev
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("attention");
        let category = match kind {
            "elicitation" => MobilePushCategory::Approval,
            "ready_to_deliver" => MobilePushCategory::Finished,
            _ => MobilePushCategory::Failure,
        };
        let pid = ev
            .get("projectId")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| {
                if hub_mode {
                    ev.get("root")
                        .and_then(Value::as_str)
                        .and_then(|r| find_hub_project_id_by_root_in_hub(hub_dir, r))
                } else {
                    None
                }
            });
        mobile.notify_attention(MobileAttentionEvent {
            category,
            project_id: pid,
            task_id: task_id.to_string(),
            elicitation_id: None,
        });
    }
}

/// Builds the full Mangosteen Hub Axum router and wired subsystem state without binding a port yet.
pub fn create_hub_server(
    config: HubServerConfig,
    deps: HubServerDeps,
) -> MangosteenResult<BuiltHubServer> {
    let default_root = canonical_root(&config.root)?;
    let hub_mode = config.hub_mode;
    let hostname = config.hostname.clone();
    let hub_dir = config.hub_dir.clone().unwrap_or_else(resolve_hub_dir);
    let runtime_id = match config.runtime_id.clone() {
        Some(id) => id,
        None => ensure_runtime_id(Some(&hub_dir))?,
    };
    let instance_nonce = match config.instance_nonce.clone() {
        Some(n) => n,
        None => read_runtime_lock_record(Some(&hub_dir))
            .ok()
            .flatten()
            .map(|r| r.instance_nonce)
            .unwrap_or_else(|| Uuid::new_v4().to_string()),
    };
    let runtime_capabilities = build_runtime_capabilities(Some(&RuntimeCapabilitiesOptions {
        scope_local: true,
        attached_runtime: Some(true),
        automations: hub_mode,
    }));

    if !is_loopback_bind(&hostname) {
        ensure_auth_credentials(Some(&hub_dir))?;
    }
    let session_verifier = SessionVerifier::new(Some(&hub_dir));
    let hub_auth_matcher = HubAuthorizationMatcher::new(Some(&hub_dir));
    let allowed_origins = match &config.allowed_origins {
        Some(list) => parse_allowed_origins(Some(&list.join(","))),
        None => parse_allowed_origins(std::env::var("MANGOSTEEN_ALLOW_ORIGINS").ok().as_deref()),
    };

    let hub_dir_prefs = hub_dir.clone();
    let executor = deps.executor.unwrap_or_else(|| {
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
                activate: Some(false),
            },
        );
    }
    let general_workspace_root = if hub_mode {
        ensure_general_workspace_initialized_sync_in_hub(&hub_dir)
            .ok()
            .map(|gw| gw.root)
    } else {
        None
    };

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

    let bound_port = Arc::new(AtomicU16::new(config.port));
    let local_ui_sockets: Arc<Mutex<HashMap<u64, LocalUiAutomationSocket>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let remote_terminal_sockets: Arc<Mutex<HashMap<u64, RemoteClientTerminalSocket>>> =
        Arc::new(Mutex::new(HashMap::new()));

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

    let port_for_preview = Arc::clone(&bound_port);
    let bus_for_preview = event_bus.clone();
    let preview_manager = Arc::new(PreviewManager::new(PreviewManagerOptions {
        get_excluded_ports: Some(Arc::new(move || {
            let p = port_for_preview.load(Ordering::SeqCst);
            let mut set = HashSet::new();
            if p > 0 {
                set.insert(p);
            }
            set
        })),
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
        github_deps: deps.github_deps.clone(),
    });

    let rpp_slot: Arc<Mutex<Option<Arc<RemotePreviewProxyManager>>>> = Arc::new(Mutex::new(None));
    let version_str = default_runtime_build_metadata().version;

    let node_tunnel = if hub_mode {
        let rpp_for_ev = Arc::clone(&rpp_slot);
        let rpp_for_state = Arc::clone(&rpp_slot);
        let bus_for_node = event_bus.clone();
        let hub_dir_node_wh = hub_dir.clone();
        let rts_for_disable = Arc::clone(&remote_terminal_sockets);
        Some(NodeTunnelServer::new(NodeTunnelServerOptions {
            hub_dir: Some(hub_dir.clone()),
            hub_version: version_str.clone(),
            local_runtime_id: Some(runtime_id.clone()),
            capabilities: Some(runtime_capabilities.clone()),
            on_node_event: Some(Arc::new(move |node_id, ev| {
                if ev.get("type").and_then(Value::as_str) == Some("task.updated")
                    && ev.get("reason").and_then(Value::as_str) == Some("preview.updated")
                    && let Some(tid) = ev.get("taskId").and_then(Value::as_str)
                    && ev.get("previewState").and_then(Value::as_str) != Some("running")
                    && let Some(rpp) = rpp_for_ev
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                {
                    rpp.close_for_node_task(node_id, tid);
                }
                bus_for_node.publish(ev.clone(), RuntimeEventSource::Node);
                let node_name = ev.get("nodeName").and_then(Value::as_str);
                dispatch_attention_webhook(
                    &hub_dir_node_wh,
                    hub_mode,
                    &ev,
                    Some((node_id, node_name)),
                );
            })),
            on_node_state_change: Some(Arc::new(move |node_id, online| {
                if !online
                    && let Some(rpp) = rpp_for_state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                {
                    rpp.close_for_node(node_id);
                }
            })),
            on_node_terminal_disabled: Some(Arc::new(move |node_id| {
                let mut guard = rts_for_disable.lock().unwrap_or_else(|e| e.into_inner());
                let ids: Vec<u64> = guard
                    .iter()
                    .filter(|(_, s)| s.node_id.as_deref() == Some(node_id))
                    .map(|(id, _)| *id)
                    .collect();
                for id in ids {
                    if let Some(sock) = guard.remove(&id) {
                        let _ = sock.tx.send(AxumWsMessage::Close(Some(CloseFrame {
                            code: 4003,
                            reason: "remote terminal disabled".into(),
                        })));
                    }
                }
            })),
            ..NodeTunnelServerOptions::new(version_str.clone())
        }))
    } else {
        None
    };

    let remote_preview_proxy = node_tunnel.as_ref().map(|tunnel| {
        let ver = session_verifier.clone();
        let bind_host = hostname.clone();
        let matcher = hub_auth_matcher.clone();
        let rpp = Arc::new(RemotePreviewProxyManager::new(
            Arc::clone(tunnel),
            hostname.clone(),
            RemotePreviewProxyOptions {
                authenticate_request: Some(Arc::new(move |meta| {
                    let host_hdr = meta
                        .headers
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("host"))
                        .map(|(_, v)| v.as_str());
                    if is_local_request(meta.remote_address.as_deref(), host_hdr, &bind_host) {
                        return true;
                    }
                    let cookie = meta
                        .headers
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("cookie"))
                        .map(|(_, v)| v.as_str());
                    let auth = meta
                        .headers
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                        .map(|(_, v)| v.as_str());
                    ver.verify_raw(cookie, auth, meta.remote_address.as_deref())
                })),
                is_hub_authorization_header: Some(Arc::new(move |hdr| {
                    matcher.is_hub_authorization(hdr)
                })),
                allowed_origins: allowed_origins.clone(),
            },
        ));
        *rpp_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&rpp));
        rpp
    });

    let automations = if hub_mode {
        let exec_auto = executor.clone();
        let resolver = Arc::new(LocalProjectResolverImpl {
            hub_dir: hub_dir.clone(),
        });
        let gitee_client = Arc::new(ReqwestGiteeClient::new());
        let query_fn: AutomationQueryFn = Arc::new(move |input, previous, now, cancel| {
            let exec = exec_auto.clone();
            let res = Arc::clone(&resolver);
            let gc = Arc::clone(&gitee_client);
            Box::pin(async move {
                match input.action {
                    AutomationAction::Ask { .. } => {
                        let report =
                            query_automation_task(&exec, res.as_ref(), &input.action, cancel)
                                .await?;
                        Ok(AutomationQueryResult {
                            report,
                            snapshot: None,
                            notify: true,
                        })
                    }
                    AutomationAction::Digest { .. } | AutomationAction::Changes { .. } => {
                        let rt = tokio::runtime::Handle::current();
                        let action = input.action;
                        let token = input.token.unwrap_or_default();
                        let out = tokio::task::spawn_blocking(move || {
                            rt.block_on(query_gitee(
                                &action,
                                &token,
                                previous.as_ref(),
                                now,
                                cancel,
                                gc.as_ref(),
                            ))
                        })
                        .await
                        .map_err(|err| {
                            MangosteenError::new(
                                mgs_protocol::MangosteenErrorCode::ExecutionFailed,
                                format!("自动化查询任务异常退出: {err}"),
                            )
                        })??;
                        Ok(AutomationQueryResult {
                            report: out.report,
                            snapshot: Some(out.snapshot),
                            notify: out.notify,
                        })
                    }
                }
            })
        });
        let ui_sockets_auto = Arc::clone(&local_ui_sockets);
        let on_update = Arc::new(move |update: AutomationUpdate| {
            let mut val = serde_json::to_value(&update).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("type".into(), json!("automation.updated"));
            }
            let text = val.to_string();
            let guard = ui_sockets_auto.lock().unwrap_or_else(|e| e.into_inner());
            for sock in guard.values() {
                let _ = sock.tx.send(AxumWsMessage::Text(text.clone().into()));
            }
        });
        Some(AutomationService::new(&hub_dir, query_fn, on_update, None))
    } else {
        None
    };

    let export_state = Arc::new(Mutex::new(ExportState {
        stopped: false,
        attempt_gen: 0,
        active_transport: None,
        active_key: None,
        enabled: false,
        node_id: None,
        hub_url: None,
        meta_error: None,
        transport_error: None,
    }));
    let export_reload_lock = Arc::new(AsyncMutex::new(()));

    let export_for_status = Arc::clone(&export_state);
    let get_node_export_status: Arc<dyn Fn() -> NodeExportStatus + Send + Sync> =
        Arc::new(move || {
            let ex = export_for_status.lock().unwrap_or_else(|e| e.into_inner());
            let connected = ex
                .active_transport
                .as_ref()
                .is_some_and(|t| t.get_status() == NodeClientStatus::Connected);
            NodeExportStatus {
                enabled: ex.enabled,
                connected,
                node_id: ex.node_id.clone(),
                hub_url: ex.hub_url.clone(),
                error: ex.meta_error.clone().or_else(|| {
                    if connected {
                        None
                    } else {
                        ex.transport_error.clone()
                    }
                }),
            }
        });

    let export_for_reload = Arc::clone(&export_state);
    let reload_lock_for_fn = Arc::clone(&export_reload_lock);
    let hub_dir_for_export = hub_dir.clone();
    let default_root_for_export = default_root.clone();
    let runtime_id_for_export = runtime_id.clone();
    let exec_for_export = executor.clone();
    let preview_for_export = Arc::clone(&preview_manager);
    let term_for_export = Arc::clone(&terminal_manager);
    let proj_ctx_for_export = project_api_ctx.clone();
    let bus_for_export = event_bus.clone();
    let ensure_for_export = Arc::clone(&ensure_watcher_for);
    let close_for_export = Arc::clone(&close_watcher_for);
    let get_status_for_reload = Arc::clone(&get_node_export_status);
    let version_for_export = version_str.clone();
    let commit_for_export = default_runtime_build_metadata().commit;

    let reload_node_export_core = Arc::new(move |wait_for_connect: bool| {
        let export_state = Arc::clone(&export_for_reload);
        let reload_lock = Arc::clone(&reload_lock_for_fn);
        let hub_dir = hub_dir_for_export.clone();
        let default_root = default_root_for_export.clone();
        let runtime_id = runtime_id_for_export.clone();
        let executor = exec_for_export.clone();
        let preview_manager = Arc::clone(&preview_for_export);
        let terminal_manager = Arc::clone(&term_for_export);
        let project_api_ctx = proj_ctx_for_export.clone();
        let event_bus = bus_for_export.clone();
        let ensure_watcher_for = Arc::clone(&ensure_for_export);
        let close_watcher_for = Arc::clone(&close_for_export);
        let get_status = Arc::clone(&get_status_for_reload);
        let version = version_for_export.clone();
        let commit = commit_for_export.clone();

        Box::pin(async move {
            let _guard = reload_lock.lock().await;
            let teardown = |st: &mut ExportState| {
                st.attempt_gen += 1;
                if let Some(handle) = st.active_transport.take() {
                    handle.stop();
                }
                st.active_key = None;
                st.transport_error = None;
            };

            if !hub_mode
                || export_state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .stopped
            {
                let mut st = export_state.lock().unwrap_or_else(|e| e.into_inner());
                teardown(&mut st);
                st.enabled = false;
                st.node_id = None;
                st.hub_url = None;
                st.meta_error = None;
                drop(st);
                return get_status();
            }

            let export_cfg = match read_node_export_config(Some(&hub_dir)) {
                Ok(Some(cfg)) => cfg,
                Ok(None) => {
                    let mut st = export_state.lock().unwrap_or_else(|e| e.into_inner());
                    teardown(&mut st);
                    st.enabled = false;
                    st.node_id = None;
                    st.hub_url = None;
                    st.meta_error = None;
                    drop(st);
                    return get_status();
                }
                Err(err) => {
                    let mut st = export_state.lock().unwrap_or_else(|e| e.into_inner());
                    teardown(&mut st);
                    st.enabled = false;
                    st.node_id = None;
                    st.hub_url = None;
                    st.meta_error = Some(err.message);
                    drop(st);
                    return get_status();
                }
            };

            let client_cfg = match read_node_client_config(Some(&hub_dir)) {
                Ok(cfg) => cfg,
                Err(err) => {
                    let mut st = export_state.lock().unwrap_or_else(|e| e.into_inner());
                    teardown(&mut st);
                    st.enabled = true;
                    st.node_id = Some(export_cfg.node_id);
                    st.hub_url = Some(export_cfg.hub_url);
                    st.meta_error = Some(err.message);
                    drop(st);
                    return get_status();
                }
            };

            let client_like = client_cfg.as_ref().map(|c| NodeClientConfigLike {
                hub_url: c.hub_url.clone(),
                node_id: c.node_id.clone(),
                token: Some(c.token.clone()),
            });
            let (validated_hub_url, validated_node_id) =
                match validate_node_export_against_client(&export_cfg, client_like.as_ref()) {
                    NodeExportValidationResult::Ok { hub_url, node_id } => (hub_url, node_id),
                    NodeExportValidationResult::Err { message, .. } => {
                        let mut st = export_state.lock().unwrap_or_else(|e| e.into_inner());
                        teardown(&mut st);
                        st.enabled = true;
                        st.node_id = Some(export_cfg.node_id);
                        st.hub_url = Some(export_cfg.hub_url);
                        st.meta_error = Some(message);
                        drop(st);
                        return get_status();
                    }
                };
            let token = client_cfg.expect("validated").token;

            {
                let mut st = export_state.lock().unwrap_or_else(|e| e.into_inner());
                let same = st.active_transport.is_some()
                    && st.active_key.as_ref()
                        == Some(&(
                            validated_hub_url.clone(),
                            validated_node_id.clone(),
                            token.clone(),
                        ));
                if same
                    && st
                        .active_transport
                        .as_ref()
                        .is_some_and(|t| t.get_status() == NodeClientStatus::Connected)
                {
                    st.enabled = true;
                    st.node_id = Some(validated_node_id);
                    st.hub_url = Some(validated_hub_url);
                    st.meta_error = None;
                    st.transport_error = None;
                    drop(st);
                    return get_status();
                }
                teardown(&mut st);
                st.attempt_gen += 1;
                st.enabled = true;
                st.node_id = Some(validated_node_id.clone());
                st.hub_url = Some(validated_hub_url.clone());
                st.meta_error = None;
                st.transport_error = None;
            }

            let attempt_gen = export_state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .attempt_gen;

            let (settle_tx, settle_rx) = oneshot::channel::<()>();
            let settle_slot = Arc::new(Mutex::new(Some(settle_tx)));

            // Build node-role HubApiHandler for attached-mode HTTP dispatch over the tunnel.
            let bus_node_api = event_bus.clone();
            let pm_stop = Arc::clone(&preview_manager);
            let tm_stop = Arc::clone(&terminal_manager);
            let node_api = HubApiHandler::new(HubApiDeps {
                default_root: default_root.clone(),
                hub_dir: hub_dir.clone(),
                hub_mode: true,
                runtime_role: RuntimeRole::Node,
                attached_mode: true,
                runtime_id: Some(runtime_id.clone()),
                instance_nonce: None,
                capabilities: Some(build_runtime_capabilities(Some(
                    &RuntimeCapabilitiesOptions {
                        scope_local: true,
                        attached_runtime: Some(true),
                        automations: false,
                    },
                ))),
                automations: None,
                feishu: None,
                node_tunnel: None,
                remote_preview_proxy: None,
                get_node_export_status: None,
                reload_node_export: None,
                get_bind_target: None,
                shutdown_self: None,
                executor: executor.clone(),
                project_api_ctx: project_api_ctx.clone(),
                broadcast_ui: Arc::new(move |ev| {
                    bus_node_api.publish(ev, RuntimeEventSource::Local);
                }),
                ensure_watcher_for: Arc::clone(&ensure_watcher_for),
                close_watcher_for: Some(Arc::clone(&close_watcher_for)),
                stop_project_previews: Some(Arc::new(move |root| {
                    pm_stop.stop_project_previews(root);
                    let _ = tm_stop.close_by_project(root);
                })),
                on_disable_remote_terminal: None,
            });

            let Ok(node_api) = node_api else {
                return get_status();
            };

            let http_dispatcher: Arc<dyn NodeLocalHttpDispatcher> =
                FnHttpDispatcher::new(move |req, ctx| {
                    let api = node_api.clone();
                    Box::pin(async move {
                        let method =
                            Method::from_bytes(req.method.as_bytes()).unwrap_or(Method::GET);
                        let url = Url::parse(&format!("http://127.0.0.1{}", req.path))
                            .unwrap_or_else(|_| Url::parse("http://127.0.0.1/").expect("url"));
                        let mut hmap = HeaderMap::new();
                        for (k, v) in &req.headers {
                            if let (Ok(name), Ok(val)) = (
                                axum::http::HeaderName::from_bytes(k.as_bytes()),
                                HeaderValue::from_str(v),
                            ) {
                                hmap.append(name, val);
                            }
                        }
                        let body_bytes = match req.body {
                            TunnelHttpBody::Empty => Vec::new(),
                            TunnelHttpBody::Bytes(b) => b,
                            TunnelHttpBody::Stream(mut rx) => {
                                let mut out = Vec::new();
                                while let Some(chunk) = rx.recv().await {
                                    if let Ok(c) = chunk {
                                        out.extend_from_slice(&c);
                                    }
                                }
                                out
                            }
                        };
                        let resp = match api
                            .handle(
                                &method,
                                &url,
                                &hmap,
                                &body_bytes,
                                ProjectApiRequestContext {
                                    is_local: ctx.is_local,
                                },
                            )
                            .await
                        {
                            Ok(r) => r,
                            Err(err) => error_response(&err),
                        };
                        let status = resp.status().as_u16();
                        let resp_headers: Vec<(String, String)> = resp
                            .headers()
                            .iter()
                            .filter_map(|(k, v)| {
                                v.to_str()
                                    .ok()
                                    .map(|val| (k.as_str().to_string(), val.to_string()))
                            })
                            .collect();
                        let resp_body = axum::body::to_bytes(resp.into_body(), MAX_HTTP_BODY_BYTES)
                            .await
                            .map(|b| b.to_vec())
                            .unwrap_or_default();
                        Ok(mgs_hub::nodes::TunnelHttpResponse::from_bytes(
                            status,
                            resp_headers,
                            resp_body,
                        ))
                    })
                });

            let hub_dir_snap = hub_dir.clone();
            let exec_snap = executor.clone();
            let runtime_id_snap = runtime_id.clone();
            let get_snapshot = Arc::new(move || {
                let cfg = read_hub_config_in_hub(&hub_dir_snap);
                let registered_project_id_by_root: HashMap<String, String> = cfg
                    .projects
                    .iter()
                    .map(|p| (p.root.clone(), p.id.clone()))
                    .collect();
                let raw_active_runs = exec_snap.list_active_runs(None);
                let mut run_count_by_root: HashMap<String, u64> = HashMap::new();
                for run in &raw_active_runs {
                    *run_count_by_root.entry(run.root.clone()).or_insert(0) += 1;
                }

                let telemetry = summarize_telemetry(None);
                let mut projects = Vec::new();
                for entry in &cfg.projects {
                    let root_path = PathBuf::from(&entry.root);
                    let snap = build_local_project_snapshot(&root_path, &exec_snap).ok();
                    projects.push(NodeProjectSnapshot {
                        id: entry.id.clone(),
                        name: entry.name.clone(),
                        root: entry.root.clone(),
                        pinned: entry.pinned,
                        initialized: snap.as_ref().is_some_and(|s| s.initialized),
                        is_git_repo: root_path.join(".git").exists(),
                        open_count: snap.as_ref().map(|s| s.open_count as u64).unwrap_or(0),
                        attention_count: snap
                            .as_ref()
                            .map(|s| s.attention_count as u64)
                            .unwrap_or(0),
                        running_count: run_count_by_root.get(&entry.root).copied().unwrap_or(0),
                        open_tasks: snap.and_then(|s| s.open_tasks),
                    });
                }

                let active_runs: Vec<NodeLiveRunSnapshot> = raw_active_runs
                    .into_iter()
                    .filter_map(|run| {
                        let project_id = registered_project_id_by_root.get(&run.root)?.clone();
                        if is_general_workspace_path_in_hub(&hub_dir_snap, Path::new(&run.root)) {
                            return None;
                        }
                        let action = match run.action {
                            AgentAction::Turn => "turn",
                            AgentAction::Plan => "plan",
                            AgentAction::Heal => "heal",
                            AgentAction::Review => "review",
                            AgentAction::Ask => "ask",
                            AgentAction::Summarize => "summarize",
                        }
                        .to_string();
                        let status = match run.status {
                            RunStatus::Running => NodeLiveRunStatus::Running,
                            RunStatus::Succeeded => NodeLiveRunStatus::Succeeded,
                            RunStatus::Failed => NodeLiveRunStatus::Failed,
                            RunStatus::Cancelled => NodeLiveRunStatus::Cancelled,
                        };
                        let capabilities = run.capabilities.map(|c| NodeLiveRunCapabilities {
                            steer_mode: c.steer_mode,
                            token_streaming: c.token_streaming,
                            native_resume: c.native_resume,
                        });
                        Some(NodeLiveRunSnapshot {
                            id: run.id,
                            task_id: run.task_id,
                            root: run.root,
                            project_id: Some(project_id),
                            action,
                            harness: run.harness,
                            model: run.model,
                            effective_model: run.effective_model,
                            model_fallback: run.model_fallback,
                            reasoning_effort: run.reasoning_effort,
                            status,
                            started_at: run.started_at,
                            ended_at: run.ended_at,
                            exit_code: run.exit_code,
                            duration_ms: run.duration_ms,
                            capabilities,
                            waiting_elicitation_count: run.waiting_elicitation_count as u64,
                        })
                    })
                    .collect();

                let pending_elicitations = exec_snap
                    .list_pending_elicitations(None)
                    .into_iter()
                    .filter_map(|mut item| {
                        let project_id = registered_project_id_by_root.get(&item.root)?.clone();
                        if is_general_workspace_path_in_hub(&hub_dir_snap, Path::new(&item.root)) {
                            return None;
                        }
                        item.project_id = Some(project_id);
                        Some(item)
                    })
                    .collect();

                NodeRuntimeSnapshot {
                    runtime_id: Some(runtime_id_snap.clone()),
                    protocol_version: Some(mgs_core::runtime_lease::RUNTIME_PROTOCOL_VERSION),
                    capabilities: Some(build_runtime_capabilities(Some(
                        &RuntimeCapabilitiesOptions {
                            scope_local: true,
                            attached_runtime: Some(true),
                            automations: false,
                        },
                    ))),
                    projects,
                    harnesses: exec_snap.get_harnesses_snapshot(),
                    active_runs,
                    pending_elicitations,
                    active_cooldowns: telemetry.active_cooldowns,
                    pool_cooldowns: telemetry.pool_cooldowns,
                    model_visibility: cfg.model_visibility,
                    terminal: cfg.terminal,
                }
            });

            let bus_sub = event_bus.clone();
            let hub_dir_sub = hub_dir.clone();
            let subscribe_events: mgs_hub::nodes::SubscribeEventsFn = Arc::new(move |handler| {
                let hub_dir_filter = hub_dir_sub.clone();
                let filter = RuntimeEventFilter {
                    source: Some(RuntimeEventSource::Local),
                    predicate: Some(Arc::new(move |ev, src| {
                        should_export_outbound_node_event(
                            ev,
                            src == RuntimeEventSource::Node,
                            |r| is_general_workspace_path_in_hub(&hub_dir_filter, Path::new(r)),
                        )
                    })),
                    ..Default::default()
                };
                let sub = bus_sub.subscribe(
                    Some(filter),
                    Arc::new(move |ev, _src| {
                        handler(ev.clone());
                    }),
                );
                Box::new(move || sub.unsubscribe())
            });

            let export_for_cb = Arc::clone(&export_state);
            let bus_for_cb = event_bus.clone();
            let settle_for_cb = Arc::clone(&settle_slot);
            let on_status_change =
                Arc::new(move |status: NodeClientStatus, detail: Option<String>| {
                    {
                        let mut st = export_for_cb.lock().unwrap_or_else(|e| e.into_inner());
                        if attempt_gen != st.attempt_gen {
                            return;
                        }
                        match status {
                            NodeClientStatus::Connected => st.transport_error = None,
                            NodeClientStatus::AuthFailed | NodeClientStatus::Reconnecting => {
                                st.transport_error = detail;
                            }
                            NodeClientStatus::Connecting | NodeClientStatus::Stopped => {}
                        }
                    }
                    if status != NodeClientStatus::Connecting
                        && let Some(tx) = settle_for_cb
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .take()
                    {
                        let _ = tx.send(());
                    }
                    bus_for_cb.publish(
                        json!({
                            "type": "hub.updated",
                            "reason": "node_export.updated",
                            "at": now_ms(),
                        }),
                        RuntimeEventSource::Local,
                    );
                });

            let transport = attach_node_transport(AttachNodeTransportOptions {
                hub_url: validated_hub_url.clone(),
                node_id: validated_node_id.clone(),
                token: token.clone(),
                runtime_id,
                hub_dir: Some(hub_dir),
                attached_mode: true,
                preview_manager,
                terminal_manager,
                http_dispatcher,
                get_snapshot,
                subscribe_events: Some(subscribe_events),
                version,
                commit: if commit.is_empty() {
                    None
                } else {
                    Some(commit)
                },
                protocol_version: None,
                capabilities: Some(build_runtime_capabilities(Some(
                    &RuntimeCapabilitiesOptions {
                        scope_local: true,
                        attached_runtime: Some(true),
                        automations: false,
                    },
                ))),
                base_reconnect_ms: None,
                max_reconnect_ms: None,
                on_status_change: Some(on_status_change),
            });

            let initial_status = transport.get_status();
            {
                let mut st = export_state.lock().unwrap_or_else(|e| e.into_inner());
                if st.stopped {
                    transport.stop();
                    drop(st);
                    return get_status();
                }
                st.active_transport = Some(transport);
                st.active_key = Some((validated_hub_url, validated_node_id, token));
            }

            if wait_for_connect && initial_status == NodeClientStatus::Connecting {
                let _ = tokio::time::timeout(Duration::from_millis(1_500), settle_rx).await;
            }
            get_status()
        })
    });

    let reload_for_api = Arc::clone(&reload_node_export_core);
    let reload_node_export_fn: crate::hub_api::ReloadNodeExportFn = Arc::new(move || {
        let fut = reload_for_api(true);
        Box::pin(fut)
    });

    let hostname_bind = hostname.clone();
    let port_bind = Arc::clone(&bound_port);
    let get_bind_target =
        Arc::new(move || (hostname_bind.clone(), port_bind.load(Ordering::SeqCst)));

    let pm_for_stop = Arc::clone(&preview_manager);
    let tm_for_stop = Arc::clone(&terminal_manager);
    let stop_project_previews: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |root| {
        pm_for_stop.stop_project_previews(root);
        let _ = tm_for_stop.close_by_project(root);
    });

    let rts_for_disable_pref = Arc::clone(&remote_terminal_sockets);
    let export_for_disable_pref = Arc::clone(&export_state);
    let on_disable_remote_terminal: crate::hub_api::OnDisableRemoteTerminalFn =
        Arc::new(move |node_id| {
            {
                let mut guard = rts_for_disable_pref
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let ids: Vec<u64> = guard
                    .iter()
                    .filter(|(_, s)| match node_id {
                        Some(nid) => s.node_id.as_deref() == Some(nid),
                        None => true,
                    })
                    .map(|(id, _)| *id)
                    .collect();
                for id in ids {
                    if let Some(sock) = guard.remove(&id) {
                        let _ = sock.tx.send(AxumWsMessage::Close(Some(CloseFrame {
                            code: 4003,
                            reason: "remote terminal disabled".into(),
                        })));
                    }
                }
            }
            if node_id.is_none()
                && let Some(handle) = export_for_disable_pref
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .active_transport
                    .as_ref()
            {
                handle.close_remote_terminal_streams(Some("remote terminal disabled"));
                handle.schedule_snapshot_push(0);
            }
        });

    let feishu: Option<Arc<dyn FeishuChannelService>> = deps.feishu.or_else(|| {
        if !hub_mode {
            return None;
        }
        let gen_root = general_workspace_root.clone()?;
        Some(build_hub_feishu_service(BuildHubFeishuServiceParams {
            hub_dir: hub_dir.clone(),
            general_root: gen_root,
            executor: executor.clone(),
            node_tunnel: node_tunnel.clone(),
            preview_manager: Arc::clone(&preview_manager),
            terminal_manager: Arc::clone(&terminal_manager),
            event_bus: event_bus.clone(),
            ensure_watcher_for: Arc::clone(&ensure_watcher_for),
            broadcast_ui: Arc::clone(&broadcast_ui),
            github_deps: deps.github_deps.clone(),
        }))
    });

    let hub_api = HubApiHandler::new(HubApiDeps {
        default_root: default_root.clone(),
        hub_dir: hub_dir.clone(),
        hub_mode,
        runtime_role: RuntimeRole::Hub,
        attached_mode: false,
        runtime_id: Some(runtime_id.clone()),
        instance_nonce: Some(instance_nonce.clone()),
        capabilities: Some(runtime_capabilities),
        automations: automations.clone(),
        feishu: feishu.clone(),
        node_tunnel: node_tunnel.clone(),
        remote_preview_proxy: remote_preview_proxy.clone(),
        get_node_export_status: Some(Arc::clone(&get_node_export_status)),
        reload_node_export: Some(reload_node_export_fn),
        get_bind_target: Some(get_bind_target),
        shutdown_self: None,
        executor: executor.clone(),
        project_api_ctx,
        broadcast_ui: Arc::clone(&broadcast_ui),
        ensure_watcher_for: Arc::clone(&ensure_watcher_for),
        close_watcher_for: Some(close_watcher_for),
        stop_project_previews: Some(stop_project_previews),
        on_disable_remote_terminal: Some(on_disable_remote_terminal),
    })?;

    let host_lan = hostname.clone();
    let port_lan = Arc::clone(&bound_port);
    let mobile = MobileSubsystem::new(MobileSubsystemDeps {
        runtime_id: runtime_id.clone(),
        instance_nonce: instance_nonce.clone(),
        hub_dir: hub_dir.clone(),
        hub_mode,
        default_root: default_root.clone(),
        executor: executor.clone(),
        event_bus: event_bus.clone(),
        hub_api: hub_api.clone(),
        get_lan_address_hint: Arc::new(move || {
            let p = port_lan.load(Ordering::SeqCst);
            if p == 0 {
                return None;
            }
            let h = if host_lan == "0.0.0.0" || host_lan == "::" {
                "127.0.0.1"
            } else {
                host_lan.as_str()
            };
            Some(format!("{h}:{p}"))
        }),
        broadcast_ui: Arc::clone(&broadcast_ui),
        bark_fetch_impl: deps.bark_fetch_impl,
    })?;

    // Subscribe to executor events -> eventBus + webhooks + mobile Bark.
    let bus_exec = event_bus.clone();
    let hub_dir_exec = hub_dir.clone();
    let mobile_exec = mobile.clone();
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
        bus_exec.publish(enriched.clone(), RuntimeEventSource::Local);
        dispatch_attention_webhook(&hub_dir_exec, hub_mode, &enriched, None);
        dispatch_mobile_bark(&mobile_exec, &hub_dir_exec, hub_mode, &enriched);
    }));

    // Managed roots provider shared by executor background sweep and PR watcher.
    let default_root_roots = default_root.clone();
    let hub_dir_roots = hub_dir.clone();
    let get_managed_roots: Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync> = Arc::new(move || {
        if !hub_mode {
            return vec![default_root_roots.clone()];
        }
        let mut seen = HashSet::new();
        let mut roots = Vec::new();
        if seen.insert(default_root_roots.clone()) {
            roots.push(default_root_roots.clone());
        }
        for p in read_hub_config_in_hub(&hub_dir_roots).projects {
            let pb = PathBuf::from(p.root);
            if seen.insert(pb.clone()) {
                roots.push(pb);
            }
        }
        let general_dir = general_workspace_root_in_hub(&hub_dir_roots);
        if general_dir.exists()
            && let Ok(canon) = canonical_root(&general_dir)
            && seen.insert(canon.clone())
        {
            roots.push(canon);
        }
        roots
    });

    let exec_pr_busy = executor.clone();
    let exec_pr_lock = executor.clone();
    let exec_pr_clean = executor.clone();
    let pm_pr_clean = Arc::clone(&preview_manager);
    let tm_pr_clean = Arc::clone(&terminal_manager);
    let bus_pr_upd = event_bus.clone();
    let bus_pr_att = event_bus.clone();
    let feishu_pr = feishu.clone();
    let mobile_pr = mobile.clone();
    let hub_dir_pr = hub_dir.clone();
    let pr_watcher = PrWatcher::new(PrWatcherOptions {
        get_roots: Arc::clone(&get_managed_roots),
        interval_ms: None,
        github_deps: deps.github_deps,
        is_task_busy: Some(Arc::new(move |root, tid, ignore_excl| {
            exec_pr_busy.is_task_busy(Path::new(root), tid, ignore_excl)
        })),
        with_exclusive_task_lock: Some(Arc::new(move |root, tid, busy_msg, op| {
            let exec = exec_pr_lock.clone();
            Box::pin(async move {
                exec.with_exclusive_task_lock(Path::new(&root), &tid, &busy_msg, move || op)
                    .await
            })
        })),
        on_task_updated: Some(Arc::new(move |root, tid| {
            bus_pr_upd.publish(
                json!({
                    "type": "task.updated",
                    "root": root,
                    "taskId": tid,
                }),
                RuntimeEventSource::Local,
            );
        })),
        on_worktree_cleaned: Some(Arc::new(move |root, tid| {
            let rp = Path::new(root);
            exec_pr_clean.evict_task_workers(rp, tid, Some("pr_cleanup"));
            let _ = pm_pr_clean.stop_preview(rp, tid, mgs_hub::preview::StopPreviewReason::Cleanup);
            let _ = tm_pr_clean.close_by_task(rp, tid);
        })),
        on_attention: Some(Arc::new(move |ev| {
            let at = now_ms();
            let kind_str = match ev.kind {
                PrAttentionKind::Failed => "failed",
                PrAttentionKind::Ready => "ready",
            };
            let payload = json!({
                "type": "task.attention",
                "root": ev.root,
                "taskId": ev.task_id,
                "kind": kind_str,
                "title": ev.title,
                "body": ev.body,
                "at": at,
            });
            bus_pr_att.publish(payload.clone(), RuntimeEventSource::Local);
            if let Some(f) = &feishu_pr {
                f.notify_attention(json!({
                    "root": ev.root,
                    "taskId": ev.task_id,
                    "kind": format!("pr_{kind_str}"),
                    "title": ev.title,
                    "body": ev.body,
                    "at": at,
                }));
            }
            dispatch_mobile_bark(&mobile_pr, &hub_dir_pr, hub_mode, &payload);
        })),
    });

    let web_assets = WebAssetsService::new(config.web_dist_dir);

    let state = Arc::new(HubServerState {
        hostname,
        hub_dir,
        hub_mode,
        default_root,
        bound_port,
        allowed_origins,
        session_verifier,
        event_bus,
        executor,
        preview_manager,
        terminal_manager,
        node_tunnel,
        remote_preview_proxy,
        automations,
        feishu,
        hub_api,
        mobile,
        web_assets,
        watchers,
        pr_watcher,
        export_state,
        next_ws_id: AtomicU64::new(1),
        local_ui_sockets,
        remote_terminal_sockets,
        unsub_executor: Mutex::new(Some(unsub_executor)),
        stopped: AtomicBool::new(false),
    });

    let router = Router::new()
        .fallback(handle_http_or_ws)
        .with_state(Arc::clone(&state));

    Ok(BuiltHubServer { router, state })
}

/// Binds TCP listener, starts background services (watchers, PR watcher, automations,
/// harness discovery, orphan recovery, Bonjour, outbound node export), and serves HTTP + WS.
pub async fn start_hub_server(
    config: HubServerConfig,
    deps: HubServerDeps,
) -> MangosteenResult<HubServerHandle> {
    let hub_mode = config.hub_mode;
    let hostname = config.hostname.clone();
    let bind_addr = format!("{hostname}:{}", config.port);
    let built = create_hub_server(config, deps)?;
    let state = built.state;

    let listener = TcpListener::bind(&bind_addr).await.map_err(|err| {
        MangosteenError::new(
            mgs_protocol::MangosteenErrorCode::ExecutionFailed,
            format!("绑定监听地址 {bind_addr} 失败: {err}"),
        )
    })?;
    let local_addr = listener.local_addr().map_err(|err| {
        MangosteenError::new(
            mgs_protocol::MangosteenErrorCode::ExecutionFailed,
            format!("读取监听地址失败: {err}"),
        )
    })?;
    let actual_port = local_addr.port();
    state.bound_port.store(actual_port, Ordering::SeqCst);

    if !is_loopback_bind(&hostname) {
        state.mobile.start_bonjour(actual_port);
    }

    let server_url = hub_bind_url(&hostname, actual_port);
    let started_at = now_ms();
    if hub_mode {
        if let Some(stale) = read_daemon_info_in_hub(&state.hub_dir)
            && stale.pid != std::process::id()
            && !is_process_alive(stale.pid)
        {
            append_hub_lifecycle_event_in_hub(
                &state.hub_dir,
                "unclean_shutdown",
                lifecycle_payload(&[
                    ("stalePid", json!(stale.pid)),
                    ("stalePort", json!(stale.port)),
                    ("staleStartedAt", json!(stale.started_at)),
                    ("detectedByPid", json!(std::process::id())),
                ]),
            );
        }
        let managed_service = std::env::var_os("INVOCATION_ID").is_some()
            || std::env::var_os("XPC_SERVICE_NAME").is_some();
        let _ = write_daemon_info_in_hub(
            &state.hub_dir,
            &DaemonInfo {
                pid: std::process::id(),
                port: actual_port,
                hostname: hostname.clone(),
                url: server_url.clone(),
                started_at,
                version: default_runtime_build_metadata().version,
                managed_service: managed_service.then_some(true),
            },
        );
    }

    let default_root_sweep = state.default_root.clone();
    let hub_dir_sweep = state.hub_dir.clone();
    let get_roots_fn: Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync> = Arc::new(move || {
        if !hub_mode {
            return vec![default_root_sweep.clone()];
        }
        let mut seen = HashSet::new();
        let mut roots = Vec::new();
        if seen.insert(default_root_sweep.clone()) {
            roots.push(default_root_sweep.clone());
        }
        for p in read_hub_config_in_hub(&hub_dir_sweep).projects {
            let pb = PathBuf::from(p.root);
            if seen.insert(pb.clone()) {
                roots.push(pb);
            }
        }
        let gen_dir = general_workspace_root_in_hub(&hub_dir_sweep);
        if gen_dir.exists()
            && let Ok(c) = canonical_root(&gen_dir)
            && seen.insert(c.clone())
        {
            roots.push(c);
        }
        roots
    });

    state
        .executor
        .start_background_sweep(Arc::clone(&get_roots_fn));
    state.pr_watcher.start();
    if let Some(auto) = &state.automations {
        auto.start();
    }
    state.executor.start_harness_discovery();

    // Defer watcher registration & orphan run recovery to avoid blocking readiness.
    let state_bg = Arc::clone(&state);
    let roots_bg = Arc::clone(&get_roots_fn);
    tokio::spawn(async move {
        let roots = roots_bg();
        for root in &roots {
            state_bg
                .watchers
                .ensure_watcher_for(&root.to_string_lossy());
        }
        state_bg.executor.recover_orphaned_runs(&roots).await;
    });

    if let Some(feishu_svc) = state.feishu.clone() {
        tokio::spawn(async move {
            feishu_svc.start().await;
        });
    }

    // Load node_export.json in hub_mode without blocking on remote availability.
    if hub_mode {
        let reload_url = Url::parse("http://127.0.0.1/api/hub/node-export/reload").expect("url");
        let _ = state
            .hub_api
            .handle(
                &Method::POST,
                &reload_url,
                &HeaderMap::new(),
                &[],
                ProjectApiRequestContext { is_local: true },
            )
            .await;
    }

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let state_for_serve = Arc::clone(&state);
    let router = built.router;
    let join_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
            state_for_serve.shutdown_sync();
        })
        .await;
    });

    Ok(HubServerHandle {
        addr: local_addr,
        port: actual_port,
        url: server_url,
        root: state.default_root.clone(),
        state,
        shutdown_tx: Mutex::new(Some(shutdown_tx)),
        join_handle: Mutex::new(Some(join_handle)),
    })
}

fn request_url_from_parts(uri: &Uri, headers: &HeaderMap) -> Url {
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1");
    let scheme = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("http");
    let pq = uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("/");
    Url::parse(&format!("{scheme}://{host}{pq}"))
        .unwrap_or_else(|_| Url::parse(&format!("http://127.0.0.1{pq}")).expect("fallback url"))
}

async fn handle_http_or_ws(State(state): State<Arc<HubServerState>>, req: Request) -> Response {
    Box::pin(handle_http_or_ws_inner(state, req)).await
}

async fn handle_http_or_ws_inner(state: Arc<HubServerState>, req: Request) -> Response {
    let (mut parts, body) = req.into_parts();
    let method = parts.method.clone();
    let uri = parts.uri.clone();
    let headers = parts.headers.clone();
    let url = request_url_from_parts(&uri, &headers);
    let pathname = url.path().to_string();
    let remote_addr = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip().to_string());

    // 1. `/ws/node` authenticates with dedicated per-node Bearer token + X-Mangosteen-Node-Id.
    if pathname == "/ws/node" {
        let Some(tunnel) = &state.node_tunnel else {
            return (StatusCode::NOT_FOUND, "Not Found").into_response();
        };
        let header_pairs: Vec<(&str, &str)> = headers
            .iter()
            .filter_map(|(k, v)| v.to_str().ok().map(|val| (k.as_str(), val)))
            .collect();
        let Some(node_auth) = tunnel.authenticate_upgrade(header_pairs) else {
            return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
        };
        let Ok(ws_upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &state).await else {
            return (StatusCode::BAD_REQUEST, "WebSocket upgrade failed").into_response();
        };
        let tunnel_clone = Arc::clone(tunnel);
        return ws_upgrade
            .on_upgrade(move |socket| async move {
                serve_node_ws(
                    socket,
                    tunnel_clone,
                    node_auth.node_id,
                    node_auth.name,
                    node_auth.token_hash,
                )
                .await;
            })
            .into_response();
    }

    // 2. `/ws/mobile`: Noise-authenticated endpoint (rejects cross-origin browser requests).
    if pathname == "/ws/mobile" {
        if is_cross_origin_request(&method, &uri, &headers, &state.allowed_origins) {
            return (StatusCode::FORBIDDEN, "Forbidden").into_response();
        }
        let Ok(ws_upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &state).await else {
            return (StatusCode::BAD_REQUEST, "WebSocket upgrade failed").into_response();
        };
        let mobile = state.mobile.clone();
        return ws_upgrade
            .on_upgrade(move |socket| async move {
                serve_mobile_ws(socket, mobile).await;
            })
            .into_response();
    }

    // 3. Cross-origin guard on `/ws`, `/ws/terminal`, and `/api/*`.
    if (pathname == "/ws" || pathname == "/ws/terminal" || pathname.starts_with("/api/"))
        && is_cross_origin_request(&method, &uri, &headers, &state.allowed_origins)
    {
        if pathname == "/ws" || pathname == "/ws/terminal" {
            return (StatusCode::FORBIDDEN, "Forbidden").into_response();
        }
        return json_response(
            json!({ "error": { "code": "forbidden", "message": "拒绝来自其他来源的跨站请求" } }),
            StatusCode::FORBIDDEN,
        );
    }

    let host_header = headers.get("host").and_then(|v| v.to_str().ok());
    let local = is_local_request(remote_addr.as_deref(), host_header, &state.hostname);
    let authed = local
        || state
            .session_verifier
            .verify_headers(&headers, remote_addr.as_deref());

    // 4. Auth status / login / logout endpoints.
    if pathname == "/api/auth/status" && method == Method::GET {
        return json_response(
            json!({ "required": !local, "authenticated": authed }),
            StatusCode::OK,
        );
    }
    if pathname == "/api/auth/login" && method == Method::POST {
        let locked_ms = login_lock_remaining_ms(remote_addr.as_deref());
        if locked_ms > 0 {
            let secs = (locked_ms + 999) / 1000;
            return json_response(
                json!({
                    "error": {
                        "code": "rate_limited",
                        "message": format!("登录尝试过于频繁，请 {secs} 秒后再试"),
                    }
                }),
                StatusCode::TOO_MANY_REQUESTS,
            );
        }
        let body_bytes = axum::body::to_bytes(body, 64 * 1024)
            .await
            .unwrap_or_default();
        let body = match parse_json_body(&body_bytes) {
            Ok(v) => v,
            Err(err) => return error_response(&err),
        };
        let password = body.get("password").and_then(Value::as_str).unwrap_or("");
        let valid = verify_login_password(password, Some(&state.hub_dir)).unwrap_or(false);
        if !valid {
            record_login_failure(remote_addr.as_deref());
            return json_response(
                json!({ "error": { "code": "unauthorized", "message": "密码错误" } }),
                StatusCode::UNAUTHORIZED,
            );
        }
        clear_login_failures(remote_addr.as_deref());
        let token = match issue_session_token(Some(&state.hub_dir)) {
            Ok(t) => t,
            Err(err) => return error_response(&err),
        };
        let cookie = session_cookie_header(&token, is_secure_request(&headers, &uri));
        return Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/json; charset=utf-8")
            .header(CACHE_CONTROL, "no-store")
            .header(SET_COOKIE, cookie)
            .body(Body::from(r#"{"authenticated":true}"#))
            .expect("valid login response");
    }
    if pathname == "/api/auth/logout" && method == Method::POST {
        let cookie = expired_session_cookie_header(is_secure_request(&headers, &uri));
        return Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/json; charset=utf-8")
            .header(CACHE_CONTROL, "no-store")
            .header(SET_COOKIE, cookie)
            .body(Body::from(r#"{"authenticated":false}"#))
            .expect("valid logout response");
    }

    // 5. Auth enforcement on `/api/*`, `/ws`, `/ws/terminal`.
    if !authed {
        if pathname.starts_with("/api/") {
            return Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .header(CONTENT_TYPE, "application/json; charset=utf-8")
                .header(CACHE_CONTROL, "no-store")
                .header("X-Mangosteen-Auth", "session")
                .body(Body::from(
                    serde_json::to_vec(&json!({
                        "error": {
                            "code": "unauthorized",
                            "message": "需要登录；请在登录页输入访问密码",
                        }
                    }))
                    .unwrap_or_default(),
                ))
                .expect("valid 401");
        }
        if pathname == "/ws" || pathname == "/ws/terminal" {
            return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
        }
    }

    // 6. Loopback-default security boundary for Worktree PTY terminals.
    let terminal_target = if is_terminal_path(&pathname) {
        Some(resolve_terminal_target_node(&headers, &url))
    } else {
        None
    };
    if let Some(ref resolved_opt) = terminal_target
        && !local
    {
        let target_node_id = resolved_opt.as_deref();
        let hub_allowed = read_hub_config_in_hub(&state.hub_dir)
            .terminal
            .and_then(|t| t.allow_remote)
            == Some(true);
        let remote_node_allowed = target_node_id.is_some_and(|nid| {
            nid == LOCAL_NODE_ID
                || state
                    .node_tunnel
                    .as_ref()
                    .is_none_or(|t| t.get_node_terminal_allowed(nid))
        });
        if !hub_allowed || !remote_node_allowed {
            if pathname == "/ws/terminal" {
                return (StatusCode::FORBIDDEN, "Forbidden: remote terminal disabled")
                    .into_response();
            }
            return json_response(
                json!({
                    "error": {
                        "code": "forbidden",
                        "message": "远程终端默认关闭；如需在局域网使用，请在本机全局设置中显式开启远程终端",
                    }
                }),
                StatusCode::FORBIDDEN,
            );
        }
    }

    // 7. `/ws` UI live event stream.
    if pathname == "/ws" {
        let Ok(ws_upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &state).await else {
            return (StatusCode::BAD_REQUEST, "WebSocket upgrade failed").into_response();
        };
        let scope = if url.query_pairs().any(|(k, v)| k == "scope" && v == "local") {
            RuntimeEventScope::Local
        } else {
            RuntimeEventScope::All
        };
        let state_ws = Arc::clone(&state);
        return ws_upgrade
            .on_upgrade(move |socket| async move {
                serve_ui_ws(socket, state_ws, scope, local).await;
            })
            .into_response();
    }

    // 8. `/ws/terminal` local or remote PTY WebSocket.
    if pathname == "/ws/terminal" {
        let term_id = url
            .query_pairs()
            .find(|(k, _)| k == "termId")
            .map(|(_, v)| v.trim().to_string())
            .unwrap_or_default();
        let cursor = url
            .query_pairs()
            .find(|(k, _)| k == "cursor")
            .and_then(|(_, v)| v.parse::<i64>().ok())
            .filter(|&n| n >= 0);
        let target_node_id = terminal_target
            .flatten()
            .unwrap_or_else(|| LOCAL_NODE_ID.to_string());

        if target_node_id != LOCAL_NODE_ID {
            if term_id.is_empty() {
                return (StatusCode::NOT_FOUND, "Terminal session not found").into_response();
            }
            let Some(tunnel) = &state.node_tunnel else {
                return (StatusCode::SERVICE_UNAVAILABLE, "Remote node offline").into_response();
            };
            if !tunnel.is_node_online(&target_node_id) {
                return (StatusCode::SERVICE_UNAVAILABLE, "Remote node offline").into_response();
            }
            let Ok(ws_upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &state).await
            else {
                return (StatusCode::BAD_REQUEST, "WebSocket upgrade failed").into_response();
            };
            let state_ws = Arc::clone(&state);
            return ws_upgrade
                .on_upgrade(move |socket| async move {
                    serve_remote_terminal_ws(
                        socket,
                        state_ws,
                        target_node_id,
                        term_id,
                        cursor,
                        local,
                    )
                    .await;
                })
                .into_response();
        }

        if term_id.is_empty() || state.terminal_manager.get_info(&term_id).is_none() {
            return (StatusCode::NOT_FOUND, "Terminal session not found").into_response();
        }
        let Ok(ws_upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &state).await else {
            return (StatusCode::BAD_REQUEST, "WebSocket upgrade failed").into_response();
        };
        let state_ws = Arc::clone(&state);
        return ws_upgrade
            .on_upgrade(move |socket| async move {
                serve_local_terminal_ws(socket, state_ws, term_id, cursor, local).await;
            })
            .into_response();
    }

    // 9. `/api/*` dispatch (Mobile admin API first, then HubApiHandler) + optional gzip compression.
    if pathname.starts_with("/api/") {
        let raw_body = match axum::body::to_bytes(body, MAX_HTTP_BODY_BYTES).await {
            Ok(b) => b,
            Err(_) => {
                return json_response(
                    json!({ "error": { "code": "payload_too_large", "message": "请求体超过上限" } }),
                    StatusCode::PAYLOAD_TOO_LARGE,
                );
            }
        };

        let result = match state
            .mobile
            .handle_admin_api(&method, &url, &raw_body, local)
            .await
        {
            Ok(Some(resp)) => Ok(resp),
            Ok(None) => {
                state
                    .hub_api
                    .handle(
                        &method,
                        &url,
                        &headers,
                        &raw_body,
                        ProjectApiRequestContext { is_local: local },
                    )
                    .await
            }
            Err(err) => Err(err),
        };

        let response = match result {
            Ok(resp) => resp,
            Err(err) => error_response(&err),
        };

        return maybe_gzip_json_response(&method, &headers, response).await;
    }

    // 10. Static Web UI assets or fallback HTML.
    state.web_assets.serve(&method, &pathname, &headers)
}

async fn maybe_gzip_json_response(
    method: &Method,
    req_headers: &HeaderMap,
    response: Response,
) -> Response {
    if response.status() != StatusCode::OK || *method == Method::HEAD {
        return response;
    }
    let accepts_gzip = req_headers
        .get(ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.to_ascii_lowercase().contains("gzip"));
    if !accepts_gzip {
        return response;
    }
    let ct_is_json = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.starts_with("application/json"));
    if !ct_is_json || response.headers().contains_key(CONTENT_ENCODING) {
        return response;
    }

    let (mut parts, body) = response.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, MAX_HTTP_BODY_BYTES).await else {
        return Response::from_parts(parts, Body::empty());
    };
    if bytes.len() < 1024 {
        return Response::from_parts(parts, Body::from(bytes));
    }
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    if enc.write_all(&bytes).is_ok()
        && let Ok(compressed) = enc.finish()
    {
        parts
            .headers
            .insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        parts
            .headers
            .insert(VARY, HeaderValue::from_static("Accept-Encoding"));
        if let Ok(len_val) = HeaderValue::from_str(&compressed.len().to_string()) {
            parts.headers.insert(CONTENT_LENGTH, len_val);
        }
        return Response::from_parts(parts, Body::from(compressed));
    }
    Response::from_parts(parts, Body::from(bytes))
}

async fn serve_ui_ws(
    socket: WebSocket,
    state: Arc<HubServerState>,
    scope: RuntimeEventScope,
    is_local: bool,
) {
    let (mut ws_sink, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<AxumWsMessage>();
    let ws_id = state.next_ws_id.fetch_add(1, Ordering::SeqCst);

    let register_auto = is_local && scope == RuntimeEventScope::Local;
    if register_auto {
        if let Some(auto) = &state.automations {
            let msg = json!({
                "type": "automation.updated",
                "attentionCount": auto.attention_count(),
            })
            .to_string();
            let _ = out_tx.send(AxumWsMessage::Text(msg.into()));
        }
        state
            .local_ui_sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(ws_id, LocalUiAutomationSocket { tx: out_tx.clone() });
    }

    let out_tx_sub = out_tx.clone();
    let sub = state.event_bus.subscribe(
        Some(create_ui_scope_filter(scope)),
        Arc::new(move |ev, _src| {
            let _ = out_tx_sub.send(AxumWsMessage::Text(ev.to_string().into()));
        }),
    );

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if ws_sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            AxumWsMessage::Text(text) => {
                if let Ok(parsed) = serde_json::from_str::<Value>(text.as_str())
                    && parsed.get("type").and_then(Value::as_str) == Some("ping")
                {
                    let pong = json!({ "type": "pong", "ts": now_ms() }).to_string();
                    let _ = out_tx.send(AxumWsMessage::Text(pong.into()));
                }
            }
            AxumWsMessage::Binary(bin) => {
                if let Ok(parsed) = serde_json::from_slice::<Value>(&bin)
                    && parsed.get("type").and_then(Value::as_str) == Some("ping")
                {
                    let pong = json!({ "type": "pong", "ts": now_ms() }).to_string();
                    let _ = out_tx.send(AxumWsMessage::Text(pong.into()));
                }
            }
            AxumWsMessage::Ping(payload) => {
                let _ = out_tx.send(AxumWsMessage::Pong(payload));
            }
            AxumWsMessage::Close(_) => break,
            _ => {}
        }
    }

    sub.unsubscribe();
    if register_auto {
        state
            .local_ui_sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&ws_id);
    }
    drop(out_tx);
    let _ = writer.await;
}

struct AxumMobileSink {
    tx: mpsc::UnboundedSender<AxumWsMessage>,
}

impl MobileConnectionSink for AxumMobileSink {
    fn send_binary(&self, data: Vec<u8>) {
        let _ = self.tx.send(AxumWsMessage::Binary(data.into()));
    }

    fn close(&self, code: Option<u16>, reason: Option<&str>) {
        let frame = CloseFrame {
            code: code.unwrap_or(1000),
            reason: reason.unwrap_or("").to_string().into(),
        };
        let _ = self.tx.send(AxumWsMessage::Close(Some(frame)));
    }
}

async fn serve_mobile_ws(socket: WebSocket, mobile: MobileSubsystem) {
    let (mut ws_sink, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<AxumWsMessage>();
    let sink = Arc::new(AxumMobileSink { tx: out_tx.clone() });
    let session_id = mobile.channels().open_session(sink);

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let is_close = matches!(msg, AxumWsMessage::Close(_));
            if ws_sink.send(msg).await.is_err() || is_close {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            AxumWsMessage::Binary(bin) => {
                mobile
                    .channels()
                    .handle_binary_message(&session_id, &bin)
                    .await;
            }
            AxumWsMessage::Text(text) => {
                mobile
                    .channels()
                    .handle_binary_message(&session_id, text.as_bytes())
                    .await;
            }
            AxumWsMessage::Ping(payload) => {
                let _ = out_tx.send(AxumWsMessage::Pong(payload));
            }
            AxumWsMessage::Close(_) => break,
            _ => {}
        }
    }

    mobile.channels().close_session(&session_id);
    drop(out_tx);
    let _ = writer.await;
}

async fn serve_node_ws(
    socket: WebSocket,
    tunnel: Arc<NodeTunnelServer>,
    node_id: String,
    node_name: String,
    token_hash: String,
) {
    let (mut ws_sink, mut ws_rx) = socket.split();
    let (conn_id, mut out_rx) = tunnel.handle_open(&node_id, &node_name, Some(&token_hash));

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            match msg {
                TunnelOutgoingMessage::Text(text) => {
                    if ws_sink
                        .send(AxumWsMessage::Text(text.into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                TunnelOutgoingMessage::Close { code, reason } => {
                    let _ = ws_sink
                        .send(AxumWsMessage::Close(Some(CloseFrame {
                            code,
                            reason: reason.into(),
                        })))
                        .await;
                    break;
                }
            }
        }
    });

    let mut close_code: Option<u16> = None;
    let mut close_reason: Option<String> = None;
    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            AxumWsMessage::Text(text) => {
                tunnel.handle_message(conn_id, &node_id, text.as_str());
            }
            AxumWsMessage::Binary(bin) => {
                tunnel.handle_message_bytes(conn_id, &node_id, &bin);
            }
            AxumWsMessage::Close(frame) => {
                if let Some(cf) = frame {
                    close_code = Some(cf.code);
                    close_reason = Some(cf.reason.to_string());
                }
                break;
            }
            _ => {}
        }
    }

    tunnel.handle_close(conn_id, &node_id, close_code, close_reason.as_deref());
    writer.abort();
}

async fn serve_local_terminal_ws(
    socket: WebSocket,
    state: Arc<HubServerState>,
    term_id: String,
    cursor: Option<i64>,
    is_local: bool,
) {
    let Some(replayed) = state.terminal_manager.replay(&term_id, cursor) else {
        let mut s = socket;
        let _ = s
            .send(AxumWsMessage::Close(Some(CloseFrame {
                code: 1008,
                reason: "terminal not found".into(),
            })))
            .await;
        return;
    };

    let (mut ws_sink, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<AxumWsMessage>();
    let ws_id = state.next_ws_id.fetch_add(1, Ordering::SeqCst);

    if !is_local {
        state
            .remote_terminal_sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                ws_id,
                RemoteClientTerminalSocket {
                    node_id: None,
                    tx: out_tx.clone(),
                },
            );
    }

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
    let _ = out_tx.send(AxumWsMessage::Text(replay_msg.into()));

    let out_tx_sub = out_tx.clone();
    let sub = state.terminal_manager.subscribe(
        &term_id,
        Arc::new(move |ev: TerminalEvent| {
            if let Ok(text) = serde_json::to_string(&ev) {
                let _ = out_tx_sub.send(AxumWsMessage::Text(text.into()));
            }
        }),
    );

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let is_close = matches!(msg, AxumWsMessage::Close(_));
            if ws_sink.send(msg).await.is_err() || is_close {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_rx.next().await {
        let raw = match msg {
            AxumWsMessage::Text(t) => t.to_string(),
            AxumWsMessage::Binary(b) => String::from_utf8_lossy(&b).to_string(),
            AxumWsMessage::Ping(p) => {
                let _ = out_tx.send(AxumWsMessage::Pong(p));
                continue;
            }
            AxumWsMessage::Close(_) => break,
            _ => continue,
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let res = match parsed.get("type").and_then(Value::as_str) {
            Some("input") => {
                if let Some(data) = parsed.get("data").and_then(Value::as_str) {
                    state.terminal_manager.write(&term_id, data)
                } else {
                    Ok(())
                }
            }
            Some("resize") => {
                let cols = parsed.get("cols").and_then(Value::as_i64).unwrap_or(0);
                let rows = parsed.get("rows").and_then(Value::as_i64).unwrap_or(0);
                state.terminal_manager.resize(&term_id, cols, rows)
            }
            _ => Ok(()),
        };
        if let Err(err) = res {
            let err_msg = json!({ "type": "error", "message": err.message }).to_string();
            let _ = out_tx.send(AxumWsMessage::Text(err_msg.into()));
        }
    }

    sub.unsubscribe();
    if !is_local {
        state
            .remote_terminal_sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&ws_id);
    }
    drop(out_tx);
    let _ = writer.await;
}

async fn serve_remote_terminal_ws(
    socket: WebSocket,
    state: Arc<HubServerState>,
    node_id: String,
    term_id: String,
    cursor: Option<i64>,
    is_local: bool,
) {
    let Some(tunnel) = &state.node_tunnel else {
        let mut s = socket;
        let _ = s
            .send(AxumWsMessage::Close(Some(CloseFrame {
                code: 1011,
                reason: "node tunnel unavailable".into(),
            })))
            .await;
        return;
    };

    let (mut ws_sink, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<AxumWsMessage>();
    let ws_id = state.next_ws_id.fetch_add(1, Ordering::SeqCst);

    if !is_local {
        state
            .remote_terminal_sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                ws_id,
                RemoteClientTerminalSocket {
                    node_id: Some(node_id.clone()),
                    tx: out_tx.clone(),
                },
            );
    }

    let out_tx_msg = out_tx.clone();
    let out_tx_close = out_tx.clone();
    let rts_close = Arc::clone(&state.remote_terminal_sockets);
    let stream_res = tunnel.open_terminal_stream(
        &node_id,
        &term_id,
        cursor,
        TunnelStreamCallbacks {
            on_open: None,
            on_message: Arc::new(move |text: String| {
                let _ = out_tx_msg.send(AxumWsMessage::Text(text.into()));
            }),
            on_binary: None,
            on_close: Arc::new(move |code, reason| {
                rts_close
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&ws_id);
                let _ = out_tx_close.send(AxumWsMessage::Close(Some(CloseFrame {
                    code: code.unwrap_or(1000),
                    reason: reason.unwrap_or_default().into(),
                })));
            }),
        },
    );

    let stream = match stream_res {
        Ok(s) => s,
        Err(err) => {
            state
                .remote_terminal_sockets
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&ws_id);
            let _ = ws_sink
                .send(AxumWsMessage::Close(Some(CloseFrame {
                    code: 1011,
                    reason: err.message.into(),
                })))
                .await;
            return;
        }
    };

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let is_close = matches!(msg, AxumWsMessage::Close(_));
            if ws_sink.send(msg).await.is_err() || is_close {
                break;
            }
        }
    });

    let mut close_code = None;
    let mut close_reason = None;
    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            AxumWsMessage::Text(t) => stream.send(t.to_string()),
            AxumWsMessage::Binary(b) => stream.send(String::from_utf8_lossy(&b).to_string()),
            AxumWsMessage::Ping(p) => {
                let _ = out_tx.send(AxumWsMessage::Pong(p));
            }
            AxumWsMessage::Close(frame) => {
                if let Some(cf) = frame {
                    close_code = Some(cf.code);
                    close_reason = Some(cf.reason.to_string());
                }
                break;
            }
            _ => {}
        }
    }

    state
        .remote_terminal_sockets
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&ws_id);
    stream.close(close_code, close_reason);
    drop(out_tx);
    let _ = writer.await;
}
