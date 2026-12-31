//! Multi-project Hub API handler, `/api/health`, `/api/hub/state` (`?scope=local`),
//! `/api/hub/attention`, projects CRUD, preferences, MCP, ACP, nodes, Feishu, self-update,
//! uploads, directory browsing, task promotion, and transparent remote-node proxying.
//!
//! Mirrors `src/server/hub_api.ts` with 100% route, payload, and security-boundary parity.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use mgs_core::attachments::{
    StageUploadInput, read_staged_attachment_for_serve_in_hub, stage_upload_in_hub,
};
use mgs_core::engine::{
    InitProjectInput, ListTasksOptions, ListTasksScope, UpdateProjectConfigPatch,
    get_project_status, init_project, is_project_initialized, list_tasks, update_project_config,
};
use mgs_core::fs::canonical_root;
use mgs_core::general_workspace::{
    ensure_general_workspace_initialized_sync_in_hub, is_general_workspace_path_in_hub,
};
use mgs_core::inbox_triage::{
    InboxElicitationInput, InboxGeneralWorkspaceInput, InboxLiveRunInput, InboxProjectInput,
    InboxSourceStateInput, collect_inbox_tasks,
};
use mgs_core::runtime_lease::{
    RUNTIME_PROTOCOL_VERSION, RuntimeCapabilitiesOptions, build_runtime_capabilities,
    ensure_runtime_id, read_runtime_lock_record,
};
use mgs_hub::acp_config::{
    AcpConfigStatus, TestCustomAcpAgentOptions, delete_custom_acp_agent, read_acp_config_file,
    sanitize_custom_acp_agent, test_custom_acp_agent, try_read_acp_config_status,
    upsert_custom_acp_agent,
};
use mgs_hub::automations::AutomationService;
use mgs_hub::executor::HubExecutor;
use mgs_hub::mcp_config::{
    TestMcpServerOptions, create_global_mcp_server, delete_global_mcp_server,
    read_global_mcp_config, sanitize_mcp_server, test_mcp_server_config, upsert_global_mcp_server,
};
use mgs_hub::model_visibility::is_harness_disabled;
use mgs_hub::nodes::{
    LOCAL_NODE_ID, NodeExportStatus, NodeSummary, NodeTunnelServer, ProxyHttpOptions,
    RemotePreviewProxyManager, TunnelHttpRequest, TunnelHttpResponse, create_registered_node,
    format_scoped_project_id, parse_scoped_project_id, remove_registered_node,
    rotate_registered_node_token,
};
use mgs_hub::notifications::{
    AttentionNotificationEvent, AttentionNotificationKind, SendWebhookOptions,
    send_webhook_notification,
};
use mgs_hub::preview::SandboxPreviewInfo;
use mgs_hub::promote::{
    OrchestratePromoteGeneralTaskDeps, OrchestratePromoteGeneralTaskInput,
    PromoteLocalProjectTarget, PromoteTargetCreatedInfo, orchestrate_promote_general_task,
};
use mgs_hub::registry::{
    RegisterHubProjectOptions, UpdateHubPreferencesPatch, UpdateHubProjectPatch, browse_directory,
    clear_active_project_for_node_in_hub, read_hub_config_in_hub, register_hub_project_in_hub,
    remove_hub_project_in_hub, set_active_general_workspace_in_hub, set_active_hub_project_in_hub,
    set_active_remote_project_in_hub, update_hub_preferences_in_hub, update_hub_project_in_hub,
};
use mgs_hub::self_update::{
    CheckHubUpdateOptions, PerformHubUpgradeOptions, ScheduleHubRestartOptions, SelfUpdateRole,
    check_hub_update, get_hub_version_info, perform_hub_upgrade, schedule_hub_restart,
};
use mgs_hub::telemetry::{clear_model_cooldown, summarize_telemetry};
use mgs_hub::types::{
    HubConfig, HubModelVisibilityConfig, HubNotificationsConfig, HubTerminalConfig,
};
use mgs_protocol::{
    DEFAULT_OUTPUT_LANGUAGE, GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME, HARNESS_IDS,
    MAX_ATTACHMENT_TOTAL_BYTES, MangosteenError, MangosteenErrorCode, MangosteenResult, McpScope,
    McpServerUpsertInput, ModelTarget, PrivacyMode, SCHEMA_VERSION, TaskDerivedStatus,
    WorkspaceKind, normalize_output_language,
};
use regex::Regex;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use crate::automation_api::handle_automation_api;
use crate::project_api::handle_project_api;
use crate::project_api::shared::{
    BroadcastUiFn, EnsureWatcherFn, LocalProjectSnapshot, ProjectApiContext,
    ProjectApiRequestContext, build_local_project_snapshot, bytes_response, json_response,
    parse_json_body,
};

const PROJECT_SNAPSHOT_TTL_MS: i64 = 3_000;

static NODE_PROXY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/nodes/([a-z0-9][a-z0-9-]{0,31})(/.*)$").expect("valid node proxy regex")
});
static STAGED_ATT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/uploads/(ATT-[A-Za-z0-9][A-Za-z0-9._-]{0,59})$")
        .expect("valid staged attachment regex")
});
static HUB_NODE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/hub/nodes/([a-z0-9][a-z0-9-]{0,31})(?:/(rotate-token))?$")
        .expect("valid hub node regex")
});
static HUB_ACTIVATE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/hub/projects/([^/]+)/activate$").expect("valid hub activate regex")
});
static HUB_PROJECT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/api/hub/projects/([^/]+)$").expect("valid hub project regex"));
static ACP_AGENT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/hub/acp-agents/([a-z0-9][a-z0-9-]{0,31})(?:/(test))?$")
        .expect("valid acp agent regex")
});
static HUB_MCP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/hub/mcp/([a-z0-9][a-z0-9_-]{0,47})(?:/(test))?$")
        .expect("valid hub mcp regex")
});
static PROMOTE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/tasks/(task-[a-z0-9]{6,24})/promote$").expect("valid promote regex")
});
static ELICIT_RESPOND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/runs/([A-Za-z0-9._-]+)/elicitations/([A-Za-z0-9._-]+)$")
        .expect("valid elicit respond regex")
});
static REMOTE_PREVIEW_TASK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/tasks/(task-[a-z0-9]{6,24})(?:/(preview))?$")
        .expect("valid remote preview task regex")
});

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeRole {
    Hub,
    Node,
}

impl RuntimeRole {
    fn as_self_update_role(self) -> SelfUpdateRole {
        match self {
            Self::Hub => SelfUpdateRole::Hub,
            Self::Node => SelfUpdateRole::Node,
        }
    }
}

/// Optional Feishu channel bridge interface so `mgs-server` can serve `/api/hub/feishu/*`
/// and forward PR/attention events once `mgs_hub::channels` is wired in.
pub trait FeishuChannelService: Send + Sync {
    fn get_settings(&self) -> Value;
    fn update<'a>(
        &'a self,
        patch: Value,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<Value>> + Send + 'a>>;
    fn send_test<'a>(&'a self) -> Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send + 'a>>;
    fn clear_focus(&self, task_id: Option<&str>) -> MangosteenResult<()>;
    fn notify_attention(&self, event: Value);
    fn start<'a>(&'a self) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async {})
    }
    fn stop(&self);
}

pub type GetNodeExportStatusFn = Arc<dyn Fn() -> NodeExportStatus + Send + Sync>;
pub type ReloadNodeExportFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = NodeExportStatus> + Send>> + Send + Sync>;
pub type GetBindTargetFn = Arc<dyn Fn() -> (String, u16) + Send + Sync>;
pub type ShutdownSelfFn = Arc<dyn Fn() + Send + Sync>;
pub type CloseWatcherFn = Arc<dyn Fn(&Path) + Send + Sync>;
pub type StopProjectPreviewsFn = Arc<dyn Fn(&Path) + Send + Sync>;
pub type OnDisableRemoteTerminalFn = Arc<dyn Fn(Option<&str>) + Send + Sync>;

pub struct HubApiDeps {
    pub default_root: PathBuf,
    pub hub_dir: PathBuf,
    pub hub_mode: bool,
    pub runtime_role: RuntimeRole,
    pub attached_mode: bool,
    pub runtime_id: Option<String>,
    pub instance_nonce: Option<String>,
    pub capabilities: Option<Vec<String>>,
    pub automations: Option<AutomationService>,
    pub feishu: Option<Arc<dyn FeishuChannelService>>,
    pub node_tunnel: Option<Arc<NodeTunnelServer>>,
    pub remote_preview_proxy: Option<Arc<RemotePreviewProxyManager>>,
    pub get_node_export_status: Option<GetNodeExportStatusFn>,
    pub reload_node_export: Option<ReloadNodeExportFn>,
    pub get_bind_target: Option<GetBindTargetFn>,
    pub shutdown_self: Option<ShutdownSelfFn>,
    pub executor: HubExecutor,
    pub project_api_ctx: ProjectApiContext,
    pub broadcast_ui: BroadcastUiFn,
    pub ensure_watcher_for: EnsureWatcherFn,
    pub close_watcher_for: Option<CloseWatcherFn>,
    pub stop_project_previews: Option<StopProjectPreviewsFn>,
    pub on_disable_remote_terminal: Option<OnDisableRemoteTerminalFn>,
}

struct CachedProjectSnapshot {
    snapshot: LocalProjectSnapshot,
    at: i64,
}

#[derive(Clone)]
pub struct HubApiHandler {
    inner: Arc<HubApiInner>,
}

struct HubApiInner {
    default_root: PathBuf,
    hub_dir: PathBuf,
    hub_mode: bool,
    runtime_role: RuntimeRole,
    attached_mode: bool,
    runtime_id: String,
    instance_nonce: String,
    capabilities: Vec<String>,
    automations: Option<AutomationService>,
    feishu: Option<Arc<dyn FeishuChannelService>>,
    node_tunnel: Option<Arc<NodeTunnelServer>>,
    remote_preview_proxy: Option<Arc<RemotePreviewProxyManager>>,
    get_node_export_status: Option<GetNodeExportStatusFn>,
    reload_node_export: Option<ReloadNodeExportFn>,
    get_bind_target: Option<GetBindTargetFn>,
    shutdown_self: Option<ShutdownSelfFn>,
    executor: HubExecutor,
    project_api_ctx: ProjectApiContext,
    broadcast_ui: BroadcastUiFn,
    ensure_watcher_for: EnsureWatcherFn,
    close_watcher_for: Option<CloseWatcherFn>,
    stop_project_previews: Option<StopProjectPreviewsFn>,
    on_disable_remote_terminal: Option<OnDisableRemoteTerminalFn>,
    snapshot_cache: Mutex<HashMap<PathBuf, CachedProjectSnapshot>>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn system_hostname() -> String {
    #[cfg(unix)]
    {
        if let Ok(h) = std::fs::read_to_string("/etc/hostname") {
            let trimmed = h.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "本机".to_string())
}

pub fn find_project_id_in_hub(hub_dir: &Path, cfg: &HubConfig, root: &str) -> Option<String> {
    if !root.is_empty() && is_general_workspace_path_in_hub(hub_dir, Path::new(root)) {
        return Some(GENERAL_WORKSPACE_ID.to_string());
    }
    cfg.projects
        .iter()
        .find(|p| p.root == root)
        .map(|p| p.id.clone())
}

fn query_param(url: &Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn strip_node_query(url: &Url) -> String {
    let mut next = url.clone();
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(k, _)| k != "node")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if kept.is_empty() {
        next.set_query(None);
    } else {
        let mut pairs = next.query_pairs_mut();
        pairs.clear();
        for (k, v) in kept {
            pairs.append_pair(&k, &v);
        }
    }
    match next.query() {
        Some(q) => format!("{}?{q}", next.path()),
        None => next.path().to_string(),
    }
}

fn rewrite_scoped_project_path(url: &Url, local_project_id: &str) -> String {
    let mut next = url.clone();
    let mut kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(k, _)| k != "node" && k != "project")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    kept.push(("project".to_string(), local_project_id.to_string()));
    {
        let mut pairs = next.query_pairs_mut();
        pairs.clear();
        for (k, v) in kept {
            pairs.append_pair(&k, &v);
        }
    }
    match next.query() {
        Some(q) => format!("{}?{q}", next.path()),
        None => next.path().to_string(),
    }
}

fn headers_to_pairs(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter_map(|(k, v)| {
            v.to_str()
                .ok()
                .map(|val| (k.as_str().to_string(), val.to_string()))
        })
        .collect()
}

async fn tunnel_response_to_axum(res: TunnelHttpResponse) -> MangosteenResult<Response> {
    let status = StatusCode::from_u16(res.status).unwrap_or(StatusCode::BAD_GATEWAY);
    let headers = res.headers.clone();
    let bytes = res.bytes().await?;
    let builder = Response::builder().status(status);
    let mut hmap = HeaderMap::new();
    for (k, v) in headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(&v),
        ) {
            hmap.append(name, val);
        }
    }
    let mut out = builder.body(Body::from(bytes)).unwrap_or_else(|_| {
        Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .body(Body::empty())
            .expect("empty response")
    });
    *out.headers_mut() = hmap;
    Ok(out)
}

fn percent_decode_segment(raw: &str) -> String {
    url::form_urlencoded::parse(format!("v={raw}").as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_else(|| raw.to_string())
}

/// Minimal RFC 2046 multipart/form-data parser for `POST /api/uploads`.
fn parse_multipart_files(
    content_type: &str,
    body: &[u8],
) -> MangosteenResult<Vec<StageUploadInput>> {
    let boundary = content_type
        .split(';')
        .skip(1)
        .find_map(|param| {
            let trimmed = param.trim();
            let (k, v) = trimmed.split_once('=')?;
            if k.trim().eq_ignore_ascii_case("boundary") {
                Some(v.trim().trim_matches('"').to_string())
            } else {
                None
            }
        })
        .filter(|b| !b.is_empty())
        .ok_or_else(|| {
            MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "multipart/form-data 缺少 boundary",
            )
        })?;

    let delimiter = format!("--{boundary}").into_bytes();
    let mut files = Vec::new();
    let mut pos = 0usize;

    while let Some(rel_start) = find_bytes(&body[pos..], &delimiter) {
        let after_delim = pos + rel_start + delimiter.len();
        if after_delim + 2 <= body.len() && &body[after_delim..after_delim + 2] == b"--" {
            break;
        }
        let part_start =
            if after_delim + 2 <= body.len() && &body[after_delim..after_delim + 2] == b"\r\n" {
                after_delim + 2
            } else if after_delim < body.len() && body[after_delim] == b'\n' {
                after_delim + 1
            } else {
                break;
            };
        let next_delim = find_bytes(&body[part_start..], &delimiter)
            .map(|offset| part_start + offset)
            .unwrap_or(body.len());
        let mut part = &body[part_start..next_delim];
        if part.ends_with(b"\r\n") {
            part = &part[..part.len() - 2];
        } else if part.ends_with(b"\n") {
            part = &part[..part.len() - 1];
        }

        let (header_bytes, payload_bytes) = if let Some(sep) = find_bytes(part, b"\r\n\r\n") {
            (&part[..sep], &part[sep + 4..])
        } else if let Some(sep) = find_bytes(part, b"\n\n") {
            (&part[..sep], &part[sep + 2..])
        } else {
            pos = next_delim;
            continue;
        };

        let header_str = String::from_utf8_lossy(header_bytes);
        let mut field_name: Option<String> = None;
        let mut file_name: Option<String> = None;
        for line in header_str.lines() {
            if let Some((k, v)) = line.split_once(':')
                && k.trim().eq_ignore_ascii_case("content-disposition")
            {
                for param in v.split(';') {
                    let trimmed = param.trim();
                    if let Some((pk, pv)) = trimmed.split_once('=') {
                        let pk_lower = pk.trim().to_ascii_lowercase();
                        let pv_clean = pv.trim().trim_matches('"').to_string();
                        if pk_lower == "name" {
                            field_name = Some(pv_clean);
                        } else if pk_lower == "filename" {
                            file_name = Some(pv_clean);
                        } else if pk_lower == "filename*"
                            && let Some(utf8_part) = pv_clean.split("''").nth(1)
                        {
                            file_name = Some(percent_decode_segment(utf8_part));
                        }
                    }
                }
            }
        }

        if field_name.as_deref() == Some("files")
            && let Some(fname) = file_name
        {
            files.push(StageUploadInput {
                name: fname,
                bytes: payload_bytes.to_vec(),
            });
        }
        pos = next_delim;
    }

    Ok(files)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

impl HubApiHandler {
    pub fn new(deps: HubApiDeps) -> MangosteenResult<Self> {
        let runtime_id = match deps.runtime_id {
            Some(id) => id,
            None => ensure_runtime_id(Some(&deps.hub_dir))?,
        };
        let instance_nonce = match deps.instance_nonce {
            Some(n) => n,
            None => read_runtime_lock_record(Some(&deps.hub_dir))
                .ok()
                .flatten()
                .map(|r| r.instance_nonce)
                .unwrap_or_else(|| Uuid::new_v4().to_string()),
        };
        let capabilities = deps.capabilities.unwrap_or_else(|| {
            build_runtime_capabilities(Some(&RuntimeCapabilitiesOptions {
                scope_local: true,
                attached_runtime: Some(deps.runtime_role == RuntimeRole::Hub || deps.attached_mode),
                automations: deps.automations.is_some(),
            }))
        });

        Ok(Self {
            inner: Arc::new(HubApiInner {
                default_root: deps.default_root,
                hub_dir: deps.hub_dir,
                hub_mode: deps.hub_mode,
                runtime_role: deps.runtime_role,
                attached_mode: deps.attached_mode,
                runtime_id,
                instance_nonce,
                capabilities,
                automations: deps.automations,
                feishu: deps.feishu,
                node_tunnel: deps.node_tunnel,
                remote_preview_proxy: deps.remote_preview_proxy,
                get_node_export_status: deps.get_node_export_status,
                reload_node_export: deps.reload_node_export,
                get_bind_target: deps.get_bind_target,
                shutdown_self: deps.shutdown_self,
                executor: deps.executor,
                project_api_ctx: deps.project_api_ctx,
                broadcast_ui: deps.broadcast_ui,
                ensure_watcher_for: deps.ensure_watcher_for,
                close_watcher_for: deps.close_watcher_for,
                stop_project_previews: deps.stop_project_previews,
                on_disable_remote_terminal: deps.on_disable_remote_terminal,
                snapshot_cache: Mutex::new(HashMap::new()),
            }),
        })
    }

    pub fn runtime_id(&self) -> &str {
        &self.inner.runtime_id
    }

    pub fn instance_nonce(&self) -> &str {
        &self.inner.instance_nonce
    }

    fn broadcast(&self, event: Value) {
        (self.inner.broadcast_ui)(event);
    }

    fn build_local_node_summary(&self, local_project_count: usize) -> NodeSummary {
        let cfg = read_hub_config_in_hub(&self.inner.hub_dir);
        let telemetry = summarize_telemetry(None);
        let version_info = get_hub_version_info(
            Some(&self.inner.hub_dir),
            self.inner.runtime_role.as_self_update_role(),
            None,
        );
        let host = system_hostname();
        NodeSummary {
            id: LOCAL_NODE_ID.to_string(),
            name: host.clone(),
            is_local: true,
            online: true,
            runtime_id: Some(self.inner.runtime_id.clone()),
            protocol_version: Some(RUNTIME_PROTOCOL_VERSION),
            capabilities: Some(self.inner.capabilities.clone()),
            platform: Some(std::env::consts::OS.to_string()),
            arch: Some(std::env::consts::ARCH.to_string()),
            version: Some(version_info.version),
            commit: if version_info.commit.is_empty() {
                None
            } else {
                Some(version_info.commit)
            },
            hostname: Some(host),
            created_at: None,
            last_seen_at: Some(now_ms()),
            connected_at: None,
            project_count: local_project_count,
            harnesses: self.inner.executor.get_harnesses_snapshot(),
            active_cooldowns: telemetry.active_cooldowns,
            pool_cooldowns: telemetry.pool_cooldowns,
            model_visibility: cfg.model_visibility,
            terminal: cfg.terminal,
            duplicate_runtime_warning: None,
        }
    }

    fn build_all_node_summaries(&self, local_project_count: Option<usize>) -> Vec<NodeSummary> {
        let count = local_project_count.unwrap_or_else(|| {
            if self.inner.hub_mode {
                read_hub_config_in_hub(&self.inner.hub_dir).projects.len()
            } else {
                1
            }
        });
        let local_summary = self.build_local_node_summary(count);
        if let Some(tunnel) = &self.inner.node_tunnel {
            tunnel
                .list_node_summaries(local_summary.clone())
                .unwrap_or_else(|_| vec![local_summary])
        } else {
            vec![local_summary]
        }
    }

    fn format_connect_command(
        headers: &HeaderMap,
        url: &Url,
        node_id: &str,
        token: &str,
    ) -> String {
        let host = header_str(headers, "host")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| match url.port() {
                Some(p) => format!("{}:{p}", url.host_str().unwrap_or("127.0.0.1")),
                None => url.host_str().unwrap_or("127.0.0.1").to_string(),
            });
        let proto = header_str(headers, "x-forwarded-proto")
            .and_then(|s| s.split(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.scheme());
        format!("mgs node connect {proto}://{host} --id {node_id} --token {token}")
    }

    fn resolve_explicit_remote_node_id(headers: &HeaderMap, url: &Url) -> Option<String> {
        let from_query = query_param(url, "node")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let from_header = header_str(headers, "x-mangosteen-node")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let candidate = from_query.or(from_header)?;
        if candidate == LOCAL_NODE_ID {
            return None;
        }
        Some(candidate)
    }

    fn resolve_general_target(&self) -> MangosteenResult<(PathBuf, Option<String>)> {
        let init = ensure_general_workspace_initialized_sync_in_hub(&self.inner.hub_dir)?;
        (self.inner.ensure_watcher_for)(&init.root);
        Ok((init.root, Some(GENERAL_WORKSPACE_ID.to_string())))
    }

    fn resolve_request_target(
        &self,
        headers: &HeaderMap,
        url: &Url,
    ) -> MangosteenResult<(PathBuf, Option<String>)> {
        let param = query_param(url, "project")
            .or_else(|| header_str(headers, "x-mangosteen-project").map(ToString::to_string));
        if let Some(pid) = param {
            if self.inner.hub_mode && pid == GENERAL_WORKSPACE_ID {
                return self.resolve_general_target();
            }
            let cfg = read_hub_config_in_hub(&self.inner.hub_dir);
            if let Some(entry) = cfg.projects.iter().find(|p| p.id == pid) {
                return Ok((PathBuf::from(&entry.root), Some(entry.id.clone())));
            }
            if !self.inner.hub_mode && pid == "default" {
                return Ok((self.inner.default_root.clone(), None));
            }
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("未找到目标项目: {pid}"),
            ));
        }
        if self.inner.hub_mode {
            let cfg = read_hub_config_in_hub(&self.inner.hub_dir);
            if cfg.active_project_id.as_deref() == Some(GENERAL_WORKSPACE_ID) {
                return self.resolve_general_target();
            }
            if let Some(active) = cfg
                .active_project_id
                .as_deref()
                .and_then(|aid| cfg.projects.iter().find(|p| p.id == aid))
                .or_else(|| cfg.projects.first())
            {
                return Ok((PathBuf::from(&active.root), Some(active.id.clone())));
            }
            return self.resolve_general_target();
        }
        Ok((self.inner.default_root.clone(), None))
    }

    fn build_hub_projects_fast(&self, cfg: &HubConfig) -> Vec<Value> {
        if !self.inner.hub_mode {
            return Vec::new();
        }
        let active_runs = self.inner.executor.list_active_runs(None);
        let mut local_run_counts: HashMap<String, usize> = HashMap::new();
        for run in active_runs {
            *local_run_counts.entry(run.root).or_insert(0) += 1;
        }
        let mut cache = self
            .inner
            .snapshot_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::with_capacity(cfg.projects.len());
        for entry in &cfg.projects {
            let root_path = PathBuf::from(&entry.root);
            let snap = if let Some(cached) = cache.get(&root_path) {
                cached.snapshot.clone()
            } else {
                match build_local_project_snapshot(&root_path, &self.inner.executor) {
                    Ok(fresh) => {
                        cache.insert(
                            root_path.clone(),
                            CachedProjectSnapshot {
                                snapshot: fresh.clone(),
                                at: now_ms(),
                            },
                        );
                        fresh
                    }
                    Err(_) => LocalProjectSnapshot {
                        initialized: false,
                        open_count: 0,
                        attention_count: 0,
                        running_count: 0,
                        open_tasks: None,
                    },
                }
            };
            let mut val = serde_json::to_value(entry).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("initialized".into(), json!(snap.initialized));
                obj.insert("isGitRepo".into(), json!(root_path.join(".git").exists()));
                obj.insert("openCount".into(), json!(snap.open_count));
                obj.insert("attentionCount".into(), json!(snap.attention_count));
                obj.insert(
                    "runningCount".into(),
                    json!(local_run_counts.get(&entry.root).copied().unwrap_or(0)),
                );
                if let Some(open_tasks) = snap.open_tasks {
                    obj.insert("openTasks".into(), json!(open_tasks));
                }
            }
            out.push(val);
        }
        out
    }

    fn build_general_workspace_summary(&self, force_refresh: bool) -> Option<Value> {
        if !self.inner.hub_mode {
            return None;
        }
        let init = ensure_general_workspace_initialized_sync_in_hub(&self.inner.hub_dir).ok()?;
        (self.inner.ensure_watcher_for)(&init.root);
        let now = now_ms();
        let snap = {
            let mut cache = self
                .inner
                .snapshot_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let needs_refresh = force_refresh
                || cache
                    .get(&init.root)
                    .is_none_or(|c| now - c.at > PROJECT_SNAPSHOT_TTL_MS);
            if needs_refresh {
                let next = build_local_project_snapshot(&init.root, &self.inner.executor)
                    .unwrap_or(LocalProjectSnapshot {
                        initialized: true,
                        open_count: 0,
                        attention_count: 0,
                        running_count: 0,
                        open_tasks: Some(Vec::new()),
                    });
                cache.insert(
                    init.root.clone(),
                    CachedProjectSnapshot {
                        snapshot: next.clone(),
                        at: now,
                    },
                );
                next
            } else {
                cache.get(&init.root).expect("cached").snapshot.clone()
            }
        };
        let running_count = self.inner.executor.list_active_runs(Some(&init.root)).len();
        let mut obj = Map::new();
        obj.insert("id".into(), json!(GENERAL_WORKSPACE_ID));
        obj.insert("kind".into(), json!("general"));
        obj.insert("name".into(), json!(GENERAL_WORKSPACE_NAME));
        obj.insert("openCount".into(), json!(snap.open_count));
        obj.insert("attentionCount".into(), json!(snap.attention_count));
        obj.insert("runningCount".into(), json!(running_count));
        if let Some(open_tasks) = snap.open_tasks {
            obj.insert("openTasks".into(), json!(open_tasks));
        }
        Some(Value::Object(obj))
    }

    fn build_hub_projects_snapshot(&self, force_refresh: bool) -> (HubConfig, Vec<Value>) {
        let cfg = read_hub_config_in_hub(&self.inner.hub_dir);
        if !self.inner.hub_mode {
            return (cfg, Vec::new());
        }
        let now = now_ms();
        {
            let mut cache = self
                .inner
                .snapshot_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for entry in &cfg.projects {
                let root_path = PathBuf::from(&entry.root);
                let stale = force_refresh
                    || cache
                        .get(&root_path)
                        .is_none_or(|c| now - c.at > PROJECT_SNAPSHOT_TTL_MS);
                if stale
                    && let Ok(fresh) =
                        build_local_project_snapshot(&root_path, &self.inner.executor)
                {
                    cache.insert(
                        root_path,
                        CachedProjectSnapshot {
                            snapshot: fresh,
                            at: now,
                        },
                    );
                }
            }
        }
        let projects = self.build_hub_projects_fast(&cfg);
        (cfg, projects)
    }

    fn build_all_hub_projects(&self, force_refresh: bool) -> (HubConfig, Vec<Value>) {
        let (cfg, local_projects) = self.build_hub_projects_snapshot(force_refresh);
        let host_name = system_hostname();
        let mut projects: Vec<Value> = local_projects
            .into_iter()
            .map(|mut p| {
                if let Some(obj) = p.as_object_mut() {
                    obj.insert("nodeId".into(), json!(LOCAL_NODE_ID));
                    obj.insert("nodeName".into(), json!(host_name));
                    obj.insert("nodeOnline".into(), json!(true));
                    obj.insert("runtimeId".into(), json!(self.inner.runtime_id));
                }
                p
            })
            .collect();
        if self.inner.hub_mode
            && let Some(tunnel) = &self.inner.node_tunnel
            && let Ok(remote) = tunnel.list_remote_projects()
        {
            for r in remote {
                if let Ok(v) = serde_json::to_value(r) {
                    projects.push(v);
                }
            }
        }
        (cfg, projects)
    }

    pub fn handle<'a>(
        &'a self,
        method: &'a Method,
        url: &'a Url,
        headers: &'a HeaderMap,
        raw_body: &'a [u8],
        req_ctx: ProjectApiRequestContext,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<Response>> + Send + 'a>> {
        Box::pin(self.handle_stage_1(method, url, headers, raw_body, req_ctx))
    }

    async fn handle_stage_1(
        &self,
        method: &Method,
        url: &Url,
        headers: &HeaderMap,
        raw_body: &[u8],
        req_ctx: ProjectApiRequestContext,
    ) -> MangosteenResult<Response> {
        let pathname = url.path();
        let is_local = req_ctx.is_local;

        if *method == Method::GET && pathname == "/api/health" {
            let version_info = get_hub_version_info(
                Some(&self.inner.hub_dir),
                self.inner.runtime_role.as_self_update_role(),
                None,
            );
            return Ok(json_response(
                json!({
                    "ok": true,
                    "root": self.inner.default_root.to_string_lossy(),
                    "serverPid": std::process::id(),
                    "hubMode": self.inner.hub_mode,
                    "schemaVersion": SCHEMA_VERSION,
                    "version": version_info.version,
                    "commit": version_info.commit,
                    "buildTime": version_info.build_time,
                    "installMode": version_info.install_mode,
                    "protocolVersion": version_info.protocol_version,
                    "runtimeId": self.inner.runtime_id,
                    "instanceNonce": self.inner.instance_nonce,
                    "capabilities": self.inner.capabilities,
                }),
                StatusCode::OK,
            ));
        }

        if *method == Method::GET && pathname == "/api/hub/version" {
            let info = get_hub_version_info(
                Some(&self.inner.hub_dir),
                self.inner.runtime_role.as_self_update_role(),
                None,
            );
            return Ok(json_response(info, StatusCode::OK));
        }

        if *method == Method::GET && pathname == "/api/hub/update-check" {
            if !self.inner.hub_mode && self.inner.runtime_role != RuntimeRole::Node {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "仅 Hub 或节点模式支持检查服务更新",
                ));
            }
            let result = check_hub_update(CheckHubUpdateOptions::default()).await;
            return Ok(json_response(result, StatusCode::OK));
        }

        if *method == Method::POST && pathname == "/api/hub/restart" {
            if self.inner.runtime_role == RuntimeRole::Node && self.inner.attached_mode {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "挂载共享模式下请直连所属设备执行服务重启",
                ));
            }
            if !self.inner.hub_mode && self.inner.runtime_role != RuntimeRole::Node {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "仅 Hub 或节点模式支持重启主控服务",
                ));
            }
            let bind = self.inner.get_bind_target.as_ref().map(|f| f());
            let result = schedule_hub_restart(ScheduleHubRestartOptions {
                hub_dir: Some(self.inner.hub_dir.clone()),
                delay_ms: None,
                role: self.inner.runtime_role.as_self_update_role(),
                hostname: bind.as_ref().map(|(h, _)| h.clone()),
                port: bind.as_ref().map(|(_, p)| *p),
                root: Some(self.inner.default_root.to_string_lossy().to_string()),
                on_shutdown: self.inner.shutdown_self.clone(),
                spawn_fn: None,
                exec_path_override: None,
            });
            let mut payload = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("ok".into(), json!(true));
            }
            return Ok(json_response(payload, StatusCode::ACCEPTED));
        }

        if *method == Method::POST && pathname == "/api/hub/upgrade" {
            if self.inner.runtime_role == RuntimeRole::Node && self.inner.attached_mode {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "挂载共享模式下请直连所属设备执行服务升级",
                ));
            }
            if !self.inner.hub_mode && self.inner.runtime_role != RuntimeRole::Node {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "仅 Hub 或节点模式支持升级主控服务",
                ));
            }
            let bind = self.inner.get_bind_target.as_ref().map(|f| f());
            let result = perform_hub_upgrade(PerformHubUpgradeOptions {
                hub_dir: Some(self.inner.hub_dir.clone()),
                role: self.inner.runtime_role.as_self_update_role(),
                manifest_url: None,
                repo: None,
                fetch_fn: None,
                skip_restart: false,
                hostname: bind.as_ref().map(|(h, _)| h.clone()),
                port: bind.as_ref().map(|(_, p)| *p),
                root: Some(self.inner.default_root.to_string_lossy().to_string()),
                on_shutdown: self.inner.shutdown_self.clone(),
                metadata_override: None,
                target_name_override: None,
                exec_path_override: None,
            })
            .await?;
            let status = if result.restarting {
                StatusCode::ACCEPTED
            } else {
                StatusCode::OK
            };
            return Ok(json_response(result, status));
        }

        // Node-view security boundary: no two-hop proxying or node management over a node tunnel.
        if self.inner.runtime_role == RuntimeRole::Node {
            if pathname == "/api/nodes" || pathname.starts_with("/api/nodes/") {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "节点视图不支持多跳或嵌套节点代理",
                ));
            }
            if pathname == "/api/hub/nodes" || pathname.starts_with("/api/hub/nodes/") {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "节点视图不支持多设备节点管理",
                ));
            }
            if pathname == "/api/hub/node-export" || pathname == "/api/hub/node-export/reload" {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "节点视图不支持管理出站共享配置",
                ));
            }
            let has_nested_node = query_param(url, "node")
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
                || header_str(headers, "x-mangosteen-node")
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty());
            if has_nested_node {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "节点视图不支持嵌套选择远端节点",
                ));
            }
            let qp = query_param(url, "project").unwrap_or_default();
            let hp = header_str(headers, "x-mangosteen-project").unwrap_or("");
            if (!qp.trim().is_empty() && parse_scoped_project_id(qp.trim()).is_remote)
                || (!hp.trim().is_empty() && parse_scoped_project_id(hp.trim()).is_remote)
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "节点视图不支持二跳访问其他远端节点项目",
                ));
            }
        }

        if pathname == "/api/hub/automations" || pathname.starts_with("/api/hub/automations/") {
            if !is_local || self.inner.runtime_role != RuntimeRole::Hub {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Forbidden,
                    "自动化仅支持本机或 SSH 回环连接",
                ));
            }
            let Some(automations) = &self.inner.automations else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "请使用多项目 Hub 运行自动化",
                ));
            };
            return handle_automation_api(
                method,
                pathname,
                raw_body,
                automations,
                CancellationToken::new(),
            )
            .await;
        }

        if pathname == "/api/hub/node-export" || pathname == "/api/hub/node-export/reload" {
            if !is_local {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Forbidden,
                    "仅允许在本机查看或重新加载节点共享配置",
                ));
            }
            if *method == Method::GET && pathname == "/api/hub/node-export" {
                let status = self
                    .inner
                    .get_node_export_status
                    .as_ref()
                    .map(|f| f())
                    .unwrap_or(NodeExportStatus {
                        enabled: false,
                        connected: false,
                        node_id: None,
                        hub_url: None,
                        error: None,
                    });
                return Ok(json_response(status, StatusCode::OK));
            }
            if *method == Method::POST && pathname == "/api/hub/node-export/reload" {
                if !self.inner.hub_mode {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CapabilityUnsupported,
                        "仅多项目 Hub 模式支持重新加载节点共享配置",
                    ));
                }
                let Some(reload_fn) = &self.inner.reload_node_export else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CapabilityUnsupported,
                        "仅多项目 Hub 模式支持重新加载节点共享配置",
                    ));
                };
                let status = reload_fn().await;
                return Ok(json_response(status, StatusCode::OK));
            }
        }

        // Explicit node proxy prefix: /api/nodes/:nodeId/...
        if let Some(caps) = NODE_PROXY_RE.captures(pathname) {
            let target_node_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let inner_path = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            if inner_path.starts_with("/api/nodes/") {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "不支持嵌套的节点代理路径",
                ));
            }
            let rest_path = match url.query() {
                Some(q) => format!("{inner_path}?{q}"),
                None => inner_path.to_string(),
            };
            if target_node_id == LOCAL_NODE_ID {
                let local_url = Url::parse(&format!(
                    "{}://{}{rest_path}",
                    url.scheme(),
                    url.authority()
                ))
                .unwrap_or_else(|_| url.clone());
                return self
                    .handle(method, &local_url, headers, raw_body, req_ctx)
                    .await;
            }
            let Some(tunnel) = &self.inner.node_tunnel else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "仅 Hub 模式支持远端节点代理",
                ));
            };
            let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &rest_path);
            tunnel_req.headers = headers_to_pairs(headers);
            if !raw_body.is_empty() && *method != Method::GET && *method != Method::HEAD {
                tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
            }
            let res = tunnel
                .proxy_http(
                    target_node_id,
                    tunnel_req,
                    &rest_path,
                    ProxyHttpOptions {
                        is_local,
                        ..Default::default()
                    },
                )
                .await?;
            return tunnel_response_to_axum(res).await;
        }

        // POST /api/uploads
        if *method == Method::POST && pathname == "/api/uploads" {
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            if raw_body.len() > MAX_ATTACHMENT_TOTAL_BYTES {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::PayloadTooLarge,
                    format!(
                        "附件上传内容超过 {} MB 上限",
                        MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024)
                    ),
                ));
            }
            let content_type = header_str(headers, "content-type").unwrap_or("");
            if !content_type
                .to_ascii_lowercase()
                .contains("multipart/form-data")
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "附件上传必须使用 multipart/form-data",
                ));
            }
            let files = parse_multipart_files(content_type, raw_body)?;
            if files.is_empty() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "请选择至少一个附件文件",
                ));
            }
            let attachments = stage_upload_in_hub(&self.inner.hub_dir, &files)?;
            return Ok(json_response(
                json!({ "attachments": attachments }),
                StatusCode::CREATED,
            ));
        }

        // GET /api/uploads/:attId
        if *method == Method::GET
            && let Some(caps) = STAGED_ATT_RE.captures(pathname)
        {
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            let att_id = percent_decode_segment(caps.get(1).map(|m| m.as_str()).unwrap_or(""));
            let served = read_staged_attachment_for_serve_in_hub(&self.inner.hub_dir, &att_id)?;
            return Ok(bytes_response(
                served.bytes,
                StatusCode::OK,
                &served.headers,
            ));
        }

        Box::pin(self.handle_stage_2(method, url, headers, raw_body, req_ctx)).await
    }

    async fn handle_stage_2(
        &self,
        method: &Method,
        url: &Url,
        headers: &HeaderMap,
        raw_body: &[u8],
        req_ctx: ProjectApiRequestContext,
    ) -> MangosteenResult<Response> {
        let pathname = url.path();
        let is_local = req_ctx.is_local;

        // /api/hub/nodes
        if pathname == "/api/hub/nodes" {
            if !self.inner.hub_mode {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "仅 Hub 模式支持多设备节点管理",
                ));
            }
            if *method == Method::GET {
                return Ok(json_response(
                    json!({ "nodes": self.build_all_node_summaries(None) }),
                    StatusCode::OK,
                ));
            }
            if *method == Method::POST {
                let body = parse_json_body(raw_body)?;
                let raw_id = body
                    .get("id")
                    .and_then(Value::as_str)
                    .or_else(|| body.get("name").and_then(Value::as_str))
                    .unwrap_or("");
                let name = body.get("name").and_then(Value::as_str);
                let created = create_registered_node(raw_id, name, Some(&self.inner.hub_dir))?;
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "node.added",
                    "nodeId": created.node.id,
                    "at": now_ms(),
                }));
                let nodes = self.build_all_node_summaries(None);
                let node_summary = nodes.iter().find(|n| n.id == created.node.id).cloned();
                return Ok(json_response(
                    json!({
                        "node": node_summary,
                        "token": created.token,
                        "connectCommand": Self::format_connect_command(headers, url, &created.node.id, &created.token),
                        "nodes": nodes,
                    }),
                    StatusCode::CREATED,
                ));
            }
        }

        if let Some(caps) = HUB_NODE_RE.captures(pathname) {
            if !self.inner.hub_mode {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "仅 Hub 模式支持多设备节点管理",
                ));
            }
            let target_node_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let sub_action = caps.get(2).map(|m| m.as_str());
            if target_node_id == LOCAL_NODE_ID {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "本机节点不可修改或删除",
                ));
            }
            if *method == Method::POST && sub_action == Some("rotate-token") {
                let rotated =
                    rotate_registered_node_token(target_node_id, Some(&self.inner.hub_dir))?;
                if let Some(tunnel) = &self.inner.node_tunnel {
                    tunnel.disconnect_node(target_node_id, Some("token rotated"));
                }
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "node.token_rotated",
                    "nodeId": rotated.node.id,
                    "at": now_ms(),
                }));
                let nodes = self.build_all_node_summaries(None);
                let node_summary = nodes.iter().find(|n| n.id == rotated.node.id).cloned();
                return Ok(json_response(
                    json!({
                        "node": node_summary,
                        "token": rotated.token,
                        "connectCommand": Self::format_connect_command(headers, url, &rotated.node.id, &rotated.token),
                        "nodes": nodes,
                    }),
                    StatusCode::OK,
                ));
            }
            if *method == Method::DELETE && sub_action.is_none() {
                remove_registered_node(target_node_id, Some(&self.inner.hub_dir))?;
                let _ = clear_active_project_for_node_in_hub(&self.inner.hub_dir, target_node_id);
                if let Some(tunnel) = &self.inner.node_tunnel {
                    tunnel.disconnect_node(target_node_id, Some("node removed"));
                }
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "node.removed",
                    "nodeId": target_node_id,
                    "at": now_ms(),
                }));
                return Ok(json_response(
                    json!({
                        "ok": true,
                        "nodes": self.build_all_node_summaries(None),
                    }),
                    StatusCode::OK,
                ));
            }
        }

        // GET /api/hub/state
        if *method == Method::GET && pathname == "/api/hub/state" {
            let is_local_scope = query_param(url, "scope").as_deref() == Some("local");
            let force_stats = query_param(url, "stats").as_deref() == Some("1");
            let (cfg, local_projects) = self.build_hub_projects_snapshot(force_stats);
            let general_workspace = self.build_general_workspace_summary(force_stats);
            let harnesses = self.inner.executor.get_harnesses_snapshot();
            let telemetry = summarize_telemetry(None);
            let host_name = system_hostname();

            let tagged_local_projects: Vec<Value> = local_projects
                .iter()
                .cloned()
                .map(|mut p| {
                    if let Some(obj) = p.as_object_mut() {
                        obj.insert("nodeId".into(), json!(LOCAL_NODE_ID));
                        obj.insert("nodeName".into(), json!(host_name));
                        obj.insert("nodeOnline".into(), json!(true));
                        obj.insert("runtimeId".into(), json!(self.inner.runtime_id));
                    }
                    p
                })
                .collect();

            let local_active_runs_raw = self.inner.executor.list_active_runs(None);
            let local_active_runs: Vec<Value> = local_active_runs_raw
                .iter()
                .map(|run| {
                    let mut v = serde_json::to_value(run).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = v.as_object_mut() {
                        if let Some(pid) =
                            find_project_id_in_hub(&self.inner.hub_dir, &cfg, &run.root)
                        {
                            obj.insert("projectId".into(), json!(pid));
                        }
                        obj.insert("nodeId".into(), json!(LOCAL_NODE_ID));
                        obj.insert("nodeName".into(), json!(host_name));
                    }
                    v
                })
                .collect();

            let local_elicitations_raw = self.inner.executor.list_pending_elicitations(None);
            let local_elicitations: Vec<Value> = local_elicitations_raw
                .iter()
                .map(|item| {
                    let mut v = serde_json::to_value(item).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = v.as_object_mut() {
                        if let Some(pid) =
                            find_project_id_in_hub(&self.inner.hub_dir, &cfg, &item.root)
                        {
                            obj.insert("projectId".into(), json!(pid));
                        }
                        obj.insert("nodeId".into(), json!(LOCAL_NODE_ID));
                        obj.insert("nodeName".into(), json!(host_name));
                    }
                    v
                })
                .collect();

            if is_local_scope {
                // STRICT: zero calls to `self.inner.node_tunnel` in `scope=local`!
                let local_scope_projects = if self.inner.hub_mode {
                    tagged_local_projects
                } else {
                    Vec::new()
                };
                let local_active_id: Option<String> = if self.inner.hub_mode {
                    match cfg.active_project_id.as_deref() {
                        Some(GENERAL_WORKSPACE_ID) => Some(GENERAL_WORKSPACE_ID.to_string()),
                        Some(aid)
                            if !parse_scoped_project_id(aid).is_remote
                                && local_scope_projects
                                    .iter()
                                    .any(|p| p.get("id").and_then(Value::as_str) == Some(aid)) =>
                        {
                            Some(aid.to_string())
                        }
                        _ => local_scope_projects
                            .first()
                            .and_then(|p| p.get("id").and_then(Value::as_str))
                            .map(ToString::to_string)
                            .or_else(|| Some(GENERAL_WORKSPACE_ID.to_string())),
                    }
                } else {
                    None
                };

                let inbox = build_inbox_from_values(
                    general_workspace.as_ref(),
                    &local_scope_projects,
                    &local_active_runs,
                    &local_elicitations,
                );

                return Ok(json_response(
                    json!({
                        "scope": "local",
                        "runtimeId": self.inner.runtime_id,
                        "capabilities": self.inner.capabilities,
                        "hubMode": self.inner.hub_mode,
                        "activeProjectId": local_active_id,
                        "generalWorkspace": general_workspace,
                        "nodes": [self.build_local_node_summary(local_projects.len())],
                        "projects": local_scope_projects,
                        "inbox": inbox,
                        "harnesses": harnesses,
                        "outputLanguage": cfg.output_language.unwrap_or(DEFAULT_OUTPUT_LANGUAGE),
                        "modelVisibility": cfg.model_visibility.unwrap_or_default(),
                        "notifications": cfg.notifications.unwrap_or_default(),
                        "terminal": cfg.terminal.unwrap_or_default(),
                        "activeRuns": local_active_runs,
                        "pendingElicitations": local_elicitations,
                        "cooldownCount": telemetry.active_cooldowns.len(),
                        "activeCooldowns": telemetry.active_cooldowns,
                        "poolCooldowns": telemetry.pool_cooldowns,
                    }),
                    StatusCode::OK,
                ));
            }

            let remote_projects: Vec<Value> = if self.inner.hub_mode
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                tunnel
                    .list_remote_projects()
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|p| serde_json::to_value(p).ok())
                    .collect()
            } else {
                Vec::new()
            };
            let mut all_projects = if self.inner.hub_mode {
                tagged_local_projects
            } else {
                Vec::new()
            };
            if self.inner.hub_mode {
                all_projects.extend(remote_projects);
            }
            let nodes = self.build_all_node_summaries(Some(local_projects.len()));
            let active_id: Option<String> = if self.inner.hub_mode {
                match cfg.active_project_id.as_deref() {
                    Some(GENERAL_WORKSPACE_ID) => Some(GENERAL_WORKSPACE_ID.to_string()),
                    Some(aid)
                        if all_projects
                            .iter()
                            .any(|p| p.get("id").and_then(Value::as_str) == Some(aid)) =>
                    {
                        Some(aid.to_string())
                    }
                    _ => all_projects
                        .first()
                        .and_then(|p| p.get("id").and_then(Value::as_str))
                        .map(ToString::to_string)
                        .or_else(|| Some(GENERAL_WORKSPACE_ID.to_string())),
                }
            } else {
                None
            };

            let mut all_runs = local_active_runs;
            let mut all_elicitations = local_elicitations;
            if self.inner.hub_mode
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                for r in tunnel.list_remote_active_runs() {
                    if let Ok(v) = serde_json::to_value(r) {
                        all_runs.push(v);
                    }
                }
                for e in tunnel.list_remote_pending_elicitations() {
                    if let Ok(v) = serde_json::to_value(e) {
                        all_elicitations.push(v);
                    }
                }
            }

            return Ok(json_response(
                json!({
                    "runtimeId": self.inner.runtime_id,
                    "capabilities": self.inner.capabilities,
                    "hubMode": self.inner.hub_mode,
                    "activeProjectId": active_id,
                    "generalWorkspace": general_workspace,
                    "nodes": nodes,
                    "projects": all_projects,
                    "harnesses": harnesses,
                    "outputLanguage": cfg.output_language.unwrap_or(DEFAULT_OUTPUT_LANGUAGE),
                    "modelVisibility": cfg.model_visibility.unwrap_or_default(),
                    "notifications": cfg.notifications.unwrap_or_default(),
                    "terminal": cfg.terminal.unwrap_or_default(),
                    "activeRuns": all_runs,
                    "pendingElicitations": all_elicitations,
                    "cooldownCount": telemetry.active_cooldowns.len(),
                    "activeCooldowns": telemetry.active_cooldowns,
                    "poolCooldowns": telemetry.pool_cooldowns,
                }),
                StatusCode::OK,
            ));
        }

        // PUT /api/hub/preferences
        if *method == Method::PUT && pathname == "/api/hub/preferences" {
            let body = parse_json_body(raw_body)?;
            if body.get("terminal").is_some() && !is_local {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Forbidden,
                    "仅允许在本机修改远程终端访问开关",
                ));
            }
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                tunnel_req = tunnel_req
                    .with_header("content-type", "application/json")
                    .with_bytes_body(serde_json::to_vec(&body).unwrap_or_default());
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                if res.is_ok() {
                    if let Some(term_val) = body.get("terminal") {
                        let allow_remote = term_val
                            .as_object()
                            .and_then(|o| o.get("allowRemote"))
                            .and_then(Value::as_bool)
                            == Some(true);
                        tunnel.set_node_terminal_allowed(&remote_node_id, allow_remote);
                        if !allow_remote && let Some(cb) = &self.inner.on_disable_remote_terminal {
                            cb(Some(&remote_node_id));
                        }
                    }
                    self.broadcast(json!({
                        "type": "hub.updated",
                        "reason": "preferences.updated",
                        "nodeId": remote_node_id,
                        "at": now_ms(),
                    }));
                }
                return tunnel_response_to_axum(res).await;
            }

            let output_language = match body.get("outputLanguage") {
                Some(v) => {
                    let parsed = v.as_str().and_then(normalize_output_language);
                    if parsed.is_none() {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("不支持的输出语言: {v}"),
                        ));
                    }
                    parsed
                }
                None => None,
            };

            let model_visibility = match body.get("modelVisibility") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(v) if v.is_object() => {
                    let parsed: HubModelVisibilityConfig = serde_json::from_value(v.clone())
                        .map_err(|e| {
                            MangosteenError::new(
                                MangosteenErrorCode::InvalidInput,
                                format!("modelVisibility 无效: {e}"),
                            )
                        })?;
                    Some(Some(parsed))
                }
                Some(_) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "modelVisibility 必须为对象或 null",
                    ));
                }
            };

            let notifications = match body.get("notifications") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(v) if v.is_object() => {
                    let parsed: HubNotificationsConfig = serde_json::from_value(v.clone())
                        .map_err(|e| {
                            MangosteenError::new(
                                MangosteenErrorCode::InvalidInput,
                                format!("notifications 无效: {e}"),
                            )
                        })?;
                    Some(Some(parsed))
                }
                Some(_) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "notifications 必须为对象或 null",
                    ));
                }
            };

            let terminal = match body.get("terminal") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(v) if v.is_object() => {
                    let parsed: HubTerminalConfig =
                        serde_json::from_value(v.clone()).map_err(|e| {
                            MangosteenError::new(
                                MangosteenErrorCode::InvalidInput,
                                format!("terminal 无效: {e}"),
                            )
                        })?;
                    Some(Some(parsed))
                }
                Some(_) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "terminal 必须为对象或 null",
                    ));
                }
            };

            let prev_visibility = read_hub_config_in_hub(&self.inner.hub_dir).model_visibility;
            let has_terminal_patch = terminal.is_some();
            let cfg = update_hub_preferences_in_hub(
                &self.inner.hub_dir,
                UpdateHubPreferencesPatch {
                    output_language,
                    model_visibility,
                    notifications,
                    terminal,
                },
            )?;
            if has_terminal_patch
                && cfg.terminal.as_ref().and_then(|t| t.allow_remote) != Some(true)
                && let Some(cb) = &self.inner.on_disable_remote_terminal
            {
                cb(None);
            }
            let reenabled_any = HARNESS_IDS.iter().any(|&id| {
                is_harness_disabled(prev_visibility.as_ref(), id)
                    && !is_harness_disabled(cfg.model_visibility.as_ref(), id)
            });
            if reenabled_any {
                self.inner.executor.trigger_harnesses_check();
            }
            self.broadcast(json!({
                "type": "hub.updated",
                "reason": "preferences.updated",
                "at": now_ms(),
            }));
            return Ok(json_response(
                json!({
                    "outputLanguage": cfg.output_language.unwrap_or(DEFAULT_OUTPUT_LANGUAGE),
                    "modelVisibility": cfg.model_visibility.unwrap_or_default(),
                    "notifications": cfg.notifications.unwrap_or_default(),
                    "terminal": cfg.terminal.unwrap_or_default(),
                }),
                StatusCode::OK,
            ));
        }

        // /api/hub/feishu/*
        if pathname == "/api/hub/feishu" || pathname.starts_with("/api/hub/feishu/") {
            let Some(feishu) = &self.inner.feishu else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "仅 Hub 模式支持飞书机器人",
                ));
            };
            if *method == Method::GET && pathname == "/api/hub/feishu" {
                return Ok(json_response(feishu.get_settings(), StatusCode::OK));
            }
            if *method == Method::PUT && pathname == "/api/hub/feishu" {
                let body = parse_json_body(raw_body)?;
                let Some(fields) = body.as_object() else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "请求体必须为 JSON 对象",
                    ));
                };
                for key in ["appId", "openId", "defaultProjectId", "appSecret"] {
                    if let Some(val) = fields.get(key)
                        && !val.is_null()
                        && !val.is_string()
                    {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("{key} 必须为字符串"),
                        ));
                    }
                }
                if let Some(v) = fields.get("enabled")
                    && !v.is_boolean()
                {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "enabled 必须为布尔值",
                    ));
                }
                if let Some(v) = fields.get("clearSecret")
                    && !v.is_boolean()
                {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "clearSecret 必须为布尔值",
                    ));
                }
                let updated = feishu.update(body).await?;
                return Ok(json_response(updated, StatusCode::OK));
            }
            if *method == Method::POST && pathname == "/api/hub/feishu/test" {
                feishu.send_test().await?;
                return Ok(json_response(json!({ "ok": true }), StatusCode::OK));
            }
            if *method == Method::DELETE && pathname == "/api/hub/feishu/focus" {
                let tid = query_param(url, "taskId");
                feishu.clear_focus(tid.as_deref())?;
                return Ok(json_response(feishu.get_settings(), StatusCode::OK));
            }
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                "未知的飞书接口",
            ));
        }

        // POST /api/hub/notifications/test
        if *method == Method::POST && pathname == "/api/hub/notifications/test" {
            let body = parse_json_body(raw_body)?;
            let saved_cfg = read_hub_config_in_hub(&self.inner.hub_dir);
            let saved = saved_cfg.notifications.clone();
            let test_config = HubNotificationsConfig {
                webhook_enabled: Some(true),
                webhook_url: body
                    .get("webhookUrl")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .or_else(|| saved.as_ref().and_then(|s| s.webhook_url.clone())),
                public_base_url: body
                    .get("publicBaseUrl")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .or_else(|| saved.as_ref().and_then(|s| s.public_base_url.clone())),
            };
            let active_proj = saved_cfg
                .active_project_id
                .as_deref()
                .and_then(|aid| saved_cfg.projects.iter().find(|p| p.id == aid));
            let result = send_webhook_notification(
                    Some(&test_config),
                    &AttentionNotificationEvent {
                        kind: AttentionNotificationKind::ReadyToDeliver,
                        project_id: saved_cfg.active_project_id.clone(),
                        project_name: active_proj.map(|p| p.name.clone()),
                        task_id: "test-notification".to_string(),
                        task_title: "Webhook 连通性测试".to_string(),
                        title: "Mangosteen · 通知通道测试成功".to_string(),
                        body: "当你离开工位时，只有在需要确认信息、检查失败、审查阻塞或可交付时才会推送通知。".to_string(),
                        at: now_ms(),
                    },
                    SendWebhookOptions {
                        strict: true,
                        ..Default::default()
                    },
                )
                .await?;
            return Ok(json_response(
                json!({ "ok": result.sent, "status": result.status }),
                StatusCode::OK,
            ));
        }

        Box::pin(self.handle_stage_3(method, url, headers, raw_body, req_ctx)).await
    }

    async fn handle_stage_3(
        &self,
        method: &Method,
        url: &Url,
        headers: &HeaderMap,
        raw_body: &[u8],
        req_ctx: ProjectApiRequestContext,
    ) -> MangosteenResult<Response> {
        let pathname = url.path();
        let is_local = req_ctx.is_local;

        // POST /api/hub/projects
        if *method == Method::POST && pathname == "/api/hub/projects" {
            let body = parse_json_body(raw_body)?;
            let target_node_id = body
                .get("nodeId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != LOCAL_NODE_ID)
                .map(ToString::to_string)
                .or_else(|| Self::resolve_explicit_remote_node_id(headers, url));
            if let Some(node_id) = target_node_id {
                if self.inner.runtime_role == RuntimeRole::Node {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CapabilityUnsupported,
                        "节点视图不支持二跳注册远端节点项目",
                    ));
                }
                let Some(tunnel) = &self.inner.node_tunnel else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CapabilityUnsupported,
                        "节点视图不支持二跳注册远端节点项目",
                    ));
                };
                let mut forwarded = body.clone();
                if let Some(obj) = forwarded.as_object_mut() {
                    obj.remove("nodeId");
                }
                let remote_res: Value = tunnel
                    .request_json(
                        &node_id,
                        "POST",
                        "/api/hub/projects",
                        Some(&forwarded),
                        None,
                    )
                    .await?;
                let remote_proj = remote_res
                    .get("project")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let local_id = remote_proj.get("id").and_then(Value::as_str).unwrap_or("");
                let scoped_id = format_scoped_project_id(&node_id, local_id);
                if body.get("activate").and_then(Value::as_bool) != Some(false) {
                    let _ = set_active_remote_project_in_hub(&self.inner.hub_dir, &scoped_id);
                }
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "project.added",
                    "nodeId": node_id,
                    "projectId": scoped_id,
                    "at": now_ms(),
                }));
                let (_, all_projects) = self.build_all_hub_projects(false);
                let mut proj_out = remote_proj;
                if let Some(obj) = proj_out.as_object_mut() {
                    obj.insert("id".into(), json!(scoped_id));
                    obj.insert("nodeId".into(), json!(node_id));
                    obj.insert(
                        "nodeName".into(),
                        json!(tunnel.get_node_display_name(&node_id)),
                    );
                    obj.insert("nodeOnline".into(), json!(true));
                }
                return Ok(json_response(
                    json!({
                        "project": proj_out,
                        "activeProjectId": scoped_id,
                        "projects": all_projects,
                    }),
                    StatusCode::CREATED,
                ));
            }

            let raw_root = body.get("root").and_then(Value::as_str).unwrap_or("");
            let init_privacy = match body.get("initPrivacy").and_then(Value::as_str) {
                Some("tracked") => PrivacyMode::Tracked,
                _ => PrivacyMode::Local,
            };
            let reg = register_hub_project_in_hub(
                &self.inner.hub_dir,
                Path::new(raw_root),
                RegisterHubProjectOptions {
                    name: body
                        .get("name")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    activate: Some(body.get("activate").and_then(Value::as_bool) != Some(false)),
                },
            )?;
            let proj_root = PathBuf::from(&reg.project.root);
            if !get_project_status(&proj_root)?.initialized {
                init_project(
                    &proj_root,
                    InitProjectInput {
                        name: Some(reg.project.name.clone()),
                        privacy_mode: Some(init_privacy),
                        ..Default::default()
                    },
                )
                .await?;
            }
            (self.inner.ensure_watcher_for)(&proj_root);
            self.broadcast(json!({
                "type": "hub.updated",
                "reason": "project.added",
                "projectId": reg.project.id,
                "at": now_ms(),
            }));
            let (cfg, projects) = self.build_all_hub_projects(true);
            return Ok(json_response(
                json!({
                    "project": reg.project,
                    "activeProjectId": cfg.active_project_id,
                    "projects": projects,
                }),
                StatusCode::CREATED,
            ));
        }

        // POST /api/hub/projects/:id/activate
        if *method == Method::POST
            && let Some(caps) = HUB_ACTIVATE_RE.captures(pathname)
        {
            let project_id = percent_decode_segment(caps.get(1).map(|m| m.as_str()).unwrap_or(""));
            let scoped = parse_scoped_project_id(&project_id);
            if scoped.is_remote {
                if self.inner.runtime_role == RuntimeRole::Node {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CapabilityUnsupported,
                        "节点视图不支持二跳激活其他远端节点项目",
                    ));
                }
                let Some(tunnel) = &self.inner.node_tunnel else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CapabilityUnsupported,
                        "节点视图不支持二跳激活其他远端节点项目",
                    ));
                };
                let remote_path = format!(
                    "/api/hub/projects/{}/activate",
                    url::form_urlencoded::byte_serialize(scoped.local_project_id.as_bytes())
                        .collect::<String>()
                );
                let _: Value = tunnel
                    .request_json(&scoped.node_id, "POST", &remote_path, None, None)
                    .await?;
                set_active_remote_project_in_hub(&self.inner.hub_dir, &project_id)?;
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "project.activated",
                    "nodeId": scoped.node_id,
                    "projectId": project_id,
                    "at": now_ms(),
                }));
                let (_, all_projects) = self.build_all_hub_projects(false);
                let activated = all_projects
                    .iter()
                    .find(|p| p.get("id").and_then(Value::as_str) == Some(project_id.as_str()))
                    .cloned();
                return Ok(json_response(
                    json!({
                        "project": activated,
                        "activeProjectId": project_id,
                        "generalWorkspace": self.build_general_workspace_summary(false),
                        "projects": all_projects,
                    }),
                    StatusCode::OK,
                ));
            }

            if self.inner.hub_mode && project_id == GENERAL_WORKSPACE_ID {
                let init = ensure_general_workspace_initialized_sync_in_hub(&self.inner.hub_dir)?;
                set_active_general_workspace_in_hub(&self.inner.hub_dir)?;
                (self.inner.ensure_watcher_for)(&init.root);
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "project.activated",
                    "projectId": GENERAL_WORKSPACE_ID,
                    "at": now_ms(),
                }));
                let (_, projects) = self.build_all_hub_projects(false);
                let general_workspace = self.build_general_workspace_summary(false);
                return Ok(json_response(
                    json!({
                        "project": general_workspace,
                        "activeProjectId": GENERAL_WORKSPACE_ID,
                        "generalWorkspace": general_workspace,
                        "projects": projects,
                    }),
                    StatusCode::OK,
                ));
            }

            let activated = set_active_hub_project_in_hub(&self.inner.hub_dir, &project_id)?;
            (self.inner.ensure_watcher_for)(Path::new(&activated.project.root));
            self.broadcast(json!({
                "type": "hub.updated",
                "reason": "project.activated",
                "projectId": activated.project.id,
                "at": activated.project.last_opened_at,
            }));
            let (cfg, projects) = self.build_all_hub_projects(false);
            return Ok(json_response(
                json!({
                    "project": activated.project,
                    "activeProjectId": cfg.active_project_id,
                    "generalWorkspace": self.build_general_workspace_summary(false),
                    "projects": projects,
                }),
                StatusCode::OK,
            ));
        }

        // PATCH / DELETE /api/hub/projects/:id
        if let Some(caps) = HUB_PROJECT_RE.captures(pathname) {
            let project_id = percent_decode_segment(caps.get(1).map(|m| m.as_str()).unwrap_or(""));
            let scoped = parse_scoped_project_id(&project_id);

            if *method == Method::PATCH {
                if scoped.is_remote {
                    if self.inner.runtime_role == RuntimeRole::Node {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::CapabilityUnsupported,
                            "节点视图不支持二跳修改其他远端节点项目",
                        ));
                    }
                    let Some(tunnel) = &self.inner.node_tunnel else {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::CapabilityUnsupported,
                            "节点视图不支持二跳修改其他远端节点项目",
                        ));
                    };
                    let body = parse_json_body(raw_body)?;
                    let remote_path = format!(
                        "/api/hub/projects/{}",
                        url::form_urlencoded::byte_serialize(scoped.local_project_id.as_bytes())
                            .collect::<String>()
                    );
                    let mut res: Value = tunnel
                        .request_json(&scoped.node_id, "PATCH", &remote_path, Some(&body), None)
                        .await?;
                    self.broadcast(json!({
                        "type": "hub.updated",
                        "reason": "project.updated",
                        "nodeId": scoped.node_id,
                        "projectId": project_id,
                        "at": now_ms(),
                    }));
                    if let Some(proj) = res.get_mut("project").and_then(Value::as_object_mut) {
                        proj.insert("id".into(), json!(project_id));
                        proj.insert("nodeId".into(), json!(scoped.node_id));
                    }
                    return Ok(json_response(res, StatusCode::OK));
                }

                if project_id == GENERAL_WORKSPACE_ID {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "内置通用会话空间不支持重命名或修改目录",
                    ));
                }
                let body = parse_json_body(raw_body)?;
                let cfg_before = read_hub_config_in_hub(&self.inner.hub_dir);
                let existing = cfg_before
                    .projects
                    .iter()
                    .find(|p| p.id == project_id)
                    .ok_or_else(|| {
                        MangosteenError::new(
                            MangosteenErrorCode::NotFound,
                            format!("未找到已注册的项目: {project_id}"),
                        )
                    })?;
                if let Some(raw_new_root) = body.get("root").and_then(Value::as_str) {
                    let candidate = canonical_root(Path::new(raw_new_root.trim()))?;
                    if candidate.to_string_lossy() != existing.root
                        && !self
                            .inner
                            .executor
                            .list_active_runs(Some(Path::new(&existing.root)))
                            .is_empty()
                    {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidTransition,
                            "该项目有正在运行的任务，请先停止后再修改目录路径",
                        ));
                    }
                }
                let updated = update_hub_project_in_hub(
                    &self.inner.hub_dir,
                    &project_id,
                    UpdateHubProjectPatch {
                        name: body
                            .get("name")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        root: body
                            .get("root")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        pinned: body.get("pinned").and_then(Value::as_bool),
                    },
                )?;
                let root_changed = updated.project.root != updated.previous_root;
                if root_changed {
                    let prev_path = PathBuf::from(&updated.previous_root);
                    let next_path = PathBuf::from(&updated.project.root);
                    if let Some(cb) = &self.inner.stop_project_previews {
                        cb(&prev_path);
                    }
                    if let Some(cb) = &self.inner.close_watcher_for {
                        cb(&prev_path);
                    }
                    {
                        let mut cache = self
                            .inner
                            .snapshot_cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        cache.remove(&prev_path);
                        cache.remove(&next_path);
                    }
                    (self.inner.ensure_watcher_for)(&next_path);
                }
                if body.get("name").and_then(Value::as_str).is_some()
                    && is_project_initialized(Path::new(&updated.project.root))
                {
                    let _ = update_project_config(
                        Path::new(&updated.project.root),
                        UpdateProjectConfigPatch {
                            name: Some(updated.project.name.clone()),
                            ..Default::default()
                        },
                    )
                    .await;
                }
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "project.updated",
                    "projectId": updated.project.id,
                    "rootChanged": root_changed,
                    "at": now_ms(),
                }));
                let (cfg, projects) = self.build_all_hub_projects(true);
                return Ok(json_response(
                    json!({
                        "project": updated.project,
                        "rootChanged": root_changed,
                        "activeProjectId": cfg.active_project_id,
                        "projects": projects,
                    }),
                    StatusCode::OK,
                ));
            }

            if *method == Method::DELETE {
                if scoped.is_remote {
                    if self.inner.runtime_role == RuntimeRole::Node {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::CapabilityUnsupported,
                            "节点视图不支持二跳移除其他远端节点项目",
                        ));
                    }
                    let Some(tunnel) = &self.inner.node_tunnel else {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::CapabilityUnsupported,
                            "节点视图不支持二跳移除其他远端节点项目",
                        ));
                    };
                    let remote_path = format!(
                        "/api/hub/projects/{}",
                        url::form_urlencoded::byte_serialize(scoped.local_project_id.as_bytes())
                            .collect::<String>()
                    );
                    let _: Value = tunnel
                        .request_json(&scoped.node_id, "DELETE", &remote_path, None, None)
                        .await?;
                    self.broadcast(json!({
                        "type": "hub.updated",
                        "reason": "project.removed",
                        "nodeId": scoped.node_id,
                        "projectId": project_id,
                        "at": now_ms(),
                    }));
                    let cfg = read_hub_config_in_hub(&self.inner.hub_dir);
                    let active = cfg.active_project_id.or_else(|| {
                        self.inner
                            .hub_mode
                            .then(|| GENERAL_WORKSPACE_ID.to_string())
                    });
                    return Ok(json_response(
                        json!({
                            "activeProjectId": active,
                            "generalWorkspace": self.build_general_workspace_summary(false),
                            "projects": self.build_all_hub_projects(false).1,
                        }),
                        StatusCode::OK,
                    ));
                }

                if project_id == GENERAL_WORKSPACE_ID {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "内置通用会话空间不可移除",
                    ));
                }
                let cfg_before = read_hub_config_in_hub(&self.inner.hub_dir);
                let existing = cfg_before
                    .projects
                    .iter()
                    .find(|p| p.id == project_id)
                    .ok_or_else(|| {
                        MangosteenError::new(
                            MangosteenErrorCode::NotFound,
                            format!("未找到已注册的项目: {project_id}"),
                        )
                    })?;
                let existing_path = PathBuf::from(&existing.root);
                if !self
                    .inner
                    .executor
                    .list_active_runs(Some(&existing_path))
                    .is_empty()
                {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidTransition,
                        "该项目有正在运行的任务，请先停止后再移除",
                    ));
                }
                if let Some(cb) = &self.inner.stop_project_previews {
                    cb(&existing_path);
                }
                if let Some(cb) = &self.inner.close_watcher_for {
                    cb(&existing_path);
                }
                {
                    let mut cache = self
                        .inner
                        .snapshot_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    cache.remove(&existing_path);
                }
                let cfg = remove_hub_project_in_hub(&self.inner.hub_dir, &project_id)?;
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "project.removed",
                    "projectId": project_id,
                    "at": now_ms(),
                }));
                let active = cfg.active_project_id.or_else(|| {
                    self.inner
                        .hub_mode
                        .then(|| GENERAL_WORKSPACE_ID.to_string())
                });
                return Ok(json_response(
                    json!({
                        "activeProjectId": active,
                        "generalWorkspace": self.build_general_workspace_summary(false),
                        "projects": self.build_all_hub_projects(false).1,
                    }),
                    StatusCode::OK,
                ));
            }
        }

        // GET /api/fs/browse
        if *method == Method::GET && pathname == "/api/fs/browse" {
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            let target = query_param(url, "path");
            let res = browse_directory(target.as_deref())?;
            return Ok(json_response(res, StatusCode::OK));
        }

        Box::pin(self.handle_stage_4(method, url, headers, raw_body, req_ctx)).await
    }

    async fn handle_stage_4(
        &self,
        method: &Method,
        url: &Url,
        headers: &HeaderMap,
        raw_body: &[u8],
        req_ctx: ProjectApiRequestContext,
    ) -> MangosteenResult<Response> {
        let pathname = url.path();
        let is_local = req_ctx.is_local;

        // /api/hub/acp-agents
        if pathname == "/api/hub/acp-agents" {
            if *method != Method::GET && !is_local {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Forbidden,
                    "仅允许在本机管理自定义 ACP Agent",
                ));
            }
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                if !raw_body.is_empty() && *method != Method::GET {
                    tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
                }
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            if *method == Method::GET {
                match try_read_acp_config_status(Some(&self.inner.hub_dir)) {
                    AcpConfigStatus::Err {
                        config_path,
                        error,
                        message_key,
                    } => {
                        return Ok(json_response(
                            json!({
                                "ok": false,
                                "configPath": config_path,
                                "error": error,
                                "messageKey": message_key,
                                "agents": [],
                            }),
                            StatusCode::OK,
                        ));
                    }
                    AcpConfigStatus::Ok {
                        config_path,
                        config,
                    } => {
                        let agents: Vec<_> = config
                            .agents
                            .iter()
                            .map(sanitize_custom_acp_agent)
                            .collect();
                        return Ok(json_response(
                            json!({
                                "ok": true,
                                "configPath": config_path,
                                "agents": agents,
                            }),
                            StatusCode::OK,
                        ));
                    }
                }
            }
            if *method == Method::PUT {
                let body = parse_json_body(raw_body)?;
                let updated = upsert_custom_acp_agent(&body, Some(&self.inner.hub_dir))?;
                if let Some(saved_id) = body
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    self.inner.executor.evict_runtime_workers(
                        &format!("acp::{saved_id}"),
                        Some("acp_config_updated"),
                    );
                }
                self.inner.executor.trigger_harnesses_check();
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "acp_agents.updated",
                    "at": now_ms(),
                }));
                let agents: Vec<_> = updated
                    .agents
                    .iter()
                    .map(sanitize_custom_acp_agent)
                    .collect();
                return Ok(json_response(
                    json!({ "ok": true, "agents": agents }),
                    StatusCode::OK,
                ));
            }
        }

        if let Some(caps) = ACP_AGENT_RE.captures(pathname) {
            if !is_local {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Forbidden,
                    "仅允许在本机管理或测试自定义 ACP Agent",
                ));
            }
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                if !raw_body.is_empty() && *method != Method::GET {
                    tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
                }
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            let agent_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let sub_action = caps.get(2).map(|m| m.as_str());
            if *method == Method::DELETE && sub_action.is_none() {
                let res = delete_custom_acp_agent(agent_id, Some(&self.inner.hub_dir))?;
                if !res.removed {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::NotFound,
                        format!("未找到自定义 ACP Agent: {agent_id}"),
                    ));
                }
                self.inner
                    .executor
                    .evict_runtime_workers(&format!("acp::{agent_id}"), Some("acp_config_deleted"));
                self.inner.executor.trigger_harnesses_check();
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "acp_agents.updated",
                    "at": now_ms(),
                }));
                let agents: Vec<_> = res
                    .config
                    .agents
                    .iter()
                    .map(sanitize_custom_acp_agent)
                    .collect();
                return Ok(json_response(
                    json!({ "ok": true, "removed": true, "agents": agents }),
                    StatusCode::OK,
                ));
            }
            if *method == Method::POST && sub_action == Some("test") {
                let cfg = read_acp_config_file(Some(&self.inner.hub_dir))?;
                let agent = cfg
                    .agents
                    .into_iter()
                    .find(|a| a.id == agent_id)
                    .ok_or_else(|| {
                        MangosteenError::new(
                            MangosteenErrorCode::NotFound,
                            format!("未找到自定义 ACP Agent: {agent_id}"),
                        )
                    })?;
                let result = test_custom_acp_agent(
                    &agent,
                    TestCustomAcpAgentOptions {
                        cwd: Some(self.inner.default_root.clone()),
                        timeout_ms: None,
                        client_version: None,
                    },
                )
                .await;
                return Ok(json_response(result, StatusCode::OK));
            }
        }

        // /api/hub/mcp
        if pathname == "/api/hub/mcp" {
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                if !raw_body.is_empty() && *method != Method::GET {
                    tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
                }
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            if *method == Method::GET {
                let cfg = read_global_mcp_config(Some(&self.inner.hub_dir))?;
                let servers: Vec<_> = cfg
                    .servers
                    .iter()
                    .map(|s| sanitize_mcp_server(s, McpScope::Global))
                    .collect();
                return Ok(json_response(
                    json!({ "ok": true, "servers": servers }),
                    StatusCode::OK,
                ));
            }
            if *method == Method::POST {
                let body: McpServerUpsertInput = serde_json::from_value(parse_json_body(raw_body)?)
                    .map_err(|e| {
                        MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("无效的 MCP Server 配置: {e}"),
                        )
                    })?;
                let created = create_global_mcp_server(&body, Some(&self.inner.hub_dir))?;
                self.inner
                    .executor
                    .evict_all_workers(Some("global_mcp_created"));
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "mcp.updated",
                    "at": now_ms(),
                }));
                let servers: Vec<_> = created
                    .servers
                    .iter()
                    .map(|s| sanitize_mcp_server(s, McpScope::Global))
                    .collect();
                return Ok(json_response(
                    json!({ "ok": true, "servers": servers }),
                    StatusCode::CREATED,
                ));
            }
            if *method == Method::PUT {
                let body: McpServerUpsertInput = serde_json::from_value(parse_json_body(raw_body)?)
                    .map_err(|e| {
                        MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("无效的 MCP Server 配置: {e}"),
                        )
                    })?;
                let updated = upsert_global_mcp_server(&body, Some(&self.inner.hub_dir))?;
                self.inner
                    .executor
                    .evict_all_workers(Some("global_mcp_updated"));
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "mcp.updated",
                    "at": now_ms(),
                }));
                let servers: Vec<_> = updated
                    .servers
                    .iter()
                    .map(|s| sanitize_mcp_server(s, McpScope::Global))
                    .collect();
                return Ok(json_response(
                    json!({ "ok": true, "servers": servers }),
                    StatusCode::OK,
                ));
            }
        }

        if let Some(caps) = HUB_MCP_RE.captures(pathname) {
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                if !raw_body.is_empty() && *method != Method::GET {
                    tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
                }
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            let server_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let sub_action = caps.get(2).map(|m| m.as_str());
            if *method == Method::DELETE && sub_action.is_none() {
                let res = delete_global_mcp_server(server_id, Some(&self.inner.hub_dir))?;
                if !res.removed {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::NotFound,
                        format!("未找到全局 MCP Server: {server_id}"),
                    ));
                }
                self.inner
                    .executor
                    .evict_all_workers(Some("global_mcp_deleted"));
                self.broadcast(json!({
                    "type": "hub.updated",
                    "reason": "mcp.updated",
                    "at": now_ms(),
                }));
                let servers: Vec<_> = res
                    .config
                    .servers
                    .iter()
                    .map(|s| sanitize_mcp_server(s, McpScope::Global))
                    .collect();
                return Ok(json_response(
                    json!({ "ok": true, "removed": true, "servers": servers }),
                    StatusCode::OK,
                ));
            }
            if *method == Method::POST && sub_action == Some("test") {
                let cfg = read_global_mcp_config(Some(&self.inner.hub_dir))?;
                let target = cfg
                    .servers
                    .into_iter()
                    .find(|s| s.id == server_id)
                    .ok_or_else(|| {
                        MangosteenError::new(
                            MangosteenErrorCode::NotFound,
                            format!("未找到全局 MCP Server: {server_id}"),
                        )
                    })?;
                let result = test_mcp_server_config(
                    &target,
                    TestMcpServerOptions {
                        scope: Some(McpScope::Global),
                        project_root: None,
                        timeout_ms: None,
                        client_version: None,
                    },
                )
                .await;
                return Ok(json_response(result, StatusCode::OK));
            }
        }

        if *method == Method::POST && pathname == "/api/hub/harnesses/refresh" {
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            let harnesses = self.inner.executor.refresh_harnesses().await;
            self.broadcast(json!({
                "type": "hub.updated",
                "reason": "harnesses.refreshed",
                "at": now_ms(),
            }));
            return Ok(json_response(
                json!({ "harnesses": harnesses }),
                StatusCode::OK,
            ));
        }

        if *method == Method::POST && pathname == "/api/hub/telemetry/clear-cooldown" {
            if let Some(remote_node_id) = Self::resolve_explicit_remote_node_id(headers, url)
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let target_path = strip_node_query(url);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &target_path);
                tunnel_req.headers = headers_to_pairs(headers);
                tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
                let res = tunnel
                    .proxy_http(
                        &remote_node_id,
                        tunnel_req,
                        &target_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
            let body = parse_json_body(raw_body)?;
            let harness = body.get("harness").and_then(Value::as_str);
            let model = body.get("model").and_then(Value::as_str);
            clear_model_cooldown(harness, model);
            self.broadcast(json!({
                "type": "hub.updated",
                "reason": "telemetry.cleared",
                "at": now_ms(),
            }));
            return Ok(json_response(
                json!({ "telemetry": summarize_telemetry(None) }),
                StatusCode::OK,
            ));
        }

        if *method == Method::GET && pathname == "/api/runs/elicitations" {
            let cfg = self
                .inner
                .hub_mode
                .then(|| read_hub_config_in_hub(&self.inner.hub_dir));
            let elicitations: Vec<Value> = self
                .inner
                .executor
                .list_pending_elicitations(None)
                .into_iter()
                .map(|item| {
                    let mut v = serde_json::to_value(&item).unwrap_or_else(|_| json!({}));
                    if let Some(ref c) = cfg
                        && let Some(pid) =
                            find_project_id_in_hub(&self.inner.hub_dir, c, &item.root)
                        && let Some(obj) = v.as_object_mut()
                    {
                        obj.insert("projectId".into(), json!(pid));
                    }
                    v
                })
                .collect();
            return Ok(json_response(
                json!({ "elicitations": elicitations }),
                StatusCode::OK,
            ));
        }

        // GET /api/hub/attention
        if *method == Method::GET && pathname == "/api/hub/attention" {
            let is_local_scope = query_param(url, "scope").as_deref() == Some("local");
            let cfg = self
                .inner
                .hub_mode
                .then(|| read_hub_config_in_hub(&self.inner.hub_dir));
            struct WsEntry {
                project_id: Option<String>,
                project_name: String,
                workspace_kind: WorkspaceKind,
                root: PathBuf,
            }
            let mut workspaces = Vec::new();
            if self.inner.hub_mode
                && let Some(ref c) = cfg
            {
                if self.inner.runtime_role != RuntimeRole::Node
                    && let Ok(init) =
                        ensure_general_workspace_initialized_sync_in_hub(&self.inner.hub_dir)
                {
                    workspaces.push(WsEntry {
                        project_id: Some(GENERAL_WORKSPACE_ID.to_string()),
                        project_name: GENERAL_WORKSPACE_NAME.to_string(),
                        workspace_kind: WorkspaceKind::General,
                        root: init.root,
                    });
                }
                for proj in &c.projects {
                    workspaces.push(WsEntry {
                        project_id: Some(proj.id.clone()),
                        project_name: proj.name.clone(),
                        workspace_kind: WorkspaceKind::Project,
                        root: PathBuf::from(&proj.root),
                    });
                }
            } else {
                let local_status = get_project_status(&self.inner.default_root).ok();
                let name = local_status
                    .and_then(|s| s.project)
                    .map(|p| p.name)
                    .filter(|n| !n.is_empty())
                    .or_else(|| {
                        self.inner
                            .default_root
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                    })
                    .unwrap_or_else(|| "当前项目".to_string());
                workspaces.push(WsEntry {
                    project_id: None,
                    project_name: name,
                    workspace_kind: WorkspaceKind::Project,
                    root: self.inner.default_root.clone(),
                });
            }

            let host_name = system_hostname();
            let mut tasks: Vec<Value> = Vec::new();
            let mut ws_by_root: HashMap<String, (Option<String>, String, WorkspaceKind)> =
                HashMap::new();

            for ws in &workspaces {
                ws_by_root.insert(
                    ws.root.to_string_lossy().to_string(),
                    (
                        ws.project_id.clone(),
                        ws.project_name.clone(),
                        ws.workspace_kind,
                    ),
                );
                let runtime = self.inner.executor.get_runtime_signals_for_root(&ws.root);
                if let Ok(open_tasks) = list_tasks(
                    &ws.root,
                    &ListTasksOptions {
                        scope: ListTasksScope::Open,
                        query: None,
                        runtime_by_task_id: Some(&runtime),
                    },
                ) {
                    for task in open_tasks {
                        if !matches!(
                            task.derived_status,
                            TaskDerivedStatus::NeedsAttention
                                | TaskDerivedStatus::ChecksFailed
                                | TaskDerivedStatus::ReviewConcern
                                | TaskDerivedStatus::ReadyToDeliver
                        ) {
                            continue;
                        }
                        let mut v = serde_json::to_value(&task).unwrap_or_else(|_| json!({}));
                        if let Some(obj) = v.as_object_mut() {
                            obj.insert("projectId".into(), json!(ws.project_id));
                            obj.insert("projectName".into(), json!(ws.project_name));
                            obj.insert("workspaceKind".into(), json!(ws.workspace_kind));
                            obj.insert("nodeId".into(), json!(LOCAL_NODE_ID));
                            obj.insert("nodeName".into(), json!(host_name));
                        }
                        tasks.push(v);
                    }
                }
            }

            let mut elicitations: Vec<Value> = self
                .inner
                .executor
                .list_pending_elicitations(None)
                .into_iter()
                .filter(|item| {
                    self.inner.runtime_role != RuntimeRole::Node
                        || !is_general_workspace_path_in_hub(
                            &self.inner.hub_dir,
                            Path::new(&item.root),
                        )
                })
                .map(|item| {
                    let ws_info = ws_by_root.get(&item.root);
                    let mut v = serde_json::to_value(&item).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = v.as_object_mut() {
                        if let Some((pid, pname, wkind)) = ws_info {
                            obj.insert("projectId".into(), json!(pid));
                            obj.insert("projectName".into(), json!(pname));
                            obj.insert("workspaceKind".into(), json!(wkind));
                        } else if let Some(ref c) = cfg
                            && let Some(pid) =
                                find_project_id_in_hub(&self.inner.hub_dir, c, &item.root)
                        {
                            obj.insert("projectId".into(), json!(pid));
                        }
                        obj.insert("nodeId".into(), json!(LOCAL_NODE_ID));
                        obj.insert("nodeName".into(), json!(host_name));
                    }
                    v
                })
                .collect();

            if is_local_scope {
                // STRICT: ZERO remote requests in `scope=local`!
                return Ok(json_response(
                    json!({
                        "scope": "local",
                        "runtimeId": self.inner.runtime_id,
                        "tasks": tasks,
                        "elicitations": elicitations,
                    }),
                    StatusCode::OK,
                ));
            }

            if self.inner.hub_mode
                && let Some(tunnel) = &self.inner.node_tunnel
            {
                let online_ids = tunnel.list_online_node_ids();
                let futs = online_ids.into_iter().map(|node_id| {
                    let tunnel = Arc::clone(tunnel);
                    async move {
                        let data: Value = tunnel
                            .request_json(&node_id, "GET", "/api/hub/attention", None, Some(4_000))
                            .await?;
                        let node_name = tunnel.get_node_display_name(&node_id);
                        Ok::<_, MangosteenError>((node_id, node_name, data))
                    }
                });
                for res in futures_util::future::join_all(futs).await {
                    let Ok((node_id, node_name, data)) = res else {
                        continue;
                    };
                    if let Some(arr) = data.get("tasks").and_then(Value::as_array) {
                        for task in arr {
                            let wkind = task.get("workspaceKind").and_then(Value::as_str);
                            let pid = task.get("projectId").and_then(Value::as_str);
                            if wkind == Some("general") || pid == Some(GENERAL_WORKSPACE_ID) {
                                continue;
                            }
                            let mut cloned = task.clone();
                            if let Some(obj) = cloned.as_object_mut() {
                                let scoped = pid.map(|p| format_scoped_project_id(&node_id, p));
                                obj.insert("projectId".into(), json!(scoped));
                                obj.insert("nodeId".into(), json!(node_id));
                                obj.insert("nodeName".into(), json!(node_name));
                            }
                            tasks.push(cloned);
                        }
                    }
                    if let Some(arr) = data.get("elicitations").and_then(Value::as_array) {
                        for item in arr {
                            let wkind = item.get("workspaceKind").and_then(Value::as_str);
                            let pid = item.get("projectId").and_then(Value::as_str);
                            if wkind == Some("general") || pid == Some(GENERAL_WORKSPACE_ID) {
                                continue;
                            }
                            let mut cloned = item.clone();
                            if let Some(obj) = cloned.as_object_mut() {
                                if let Some(p) = pid {
                                    obj.insert(
                                        "projectId".into(),
                                        json!(format_scoped_project_id(&node_id, p)),
                                    );
                                }
                                obj.insert("nodeId".into(), json!(node_id));
                                obj.insert("nodeName".into(), json!(node_name));
                            }
                            elicitations.push(cloned);
                        }
                    }
                }
            }

            return Ok(json_response(
                json!({
                    "runtimeId": self.inner.runtime_id,
                    "tasks": tasks,
                    "elicitations": elicitations,
                }),
                StatusCode::OK,
            ));
        }

        // POST /api/tasks/:id/promote
        if *method == Method::POST
            && let Some(caps) = PROMOTE_RE.captures(pathname)
        {
            if !self.inner.hub_mode {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "仅多项目 Hub 模式支持将通用会话转入项目",
                ));
            }
            let source_task_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let (source_root, source_pid) = self.resolve_request_target(headers, url)?;
            if source_pid.as_deref() != Some(GENERAL_WORKSPACE_ID) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "仅支持从通用会话转入本地项目",
                ));
            }
            let body = parse_json_body(raw_body)?;
            let target_project_id = body
                .get("targetProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if target_project_id.is_empty() || target_project_id == GENERAL_WORKSPACE_ID {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "请选择有效的目标本地项目",
                ));
            }
            if self.inner.runtime_role == RuntimeRole::Node
                && parse_scoped_project_id(&target_project_id).is_remote
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "节点视图不支持二跳转入其他远端节点项目",
                ));
            }

            let runner_override: Option<ModelTarget> = body
                .get("runnerOverride")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let promote_bridge = self.inner.node_tunnel.as_ref().map(|t| t.promote_bridge());

            let hub_dir = self.inner.hub_dir.clone();
            let resolve_local = |pid: &str| {
                read_hub_config_in_hub(&hub_dir)
                    .projects
                    .into_iter()
                    .find(|p| p.id == pid)
                    .map(|p| PromoteLocalProjectTarget {
                        id: p.id,
                        name: p.name,
                        root: PathBuf::from(p.root),
                    })
            };
            let on_source_updated = |src_root: &Path, src_id: &str| {
                self.inner
                    .snapshot_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(src_root);
                self.broadcast(json!({
                    "type": "task.updated",
                    "root": src_root.to_string_lossy(),
                    "projectId": GENERAL_WORKSPACE_ID,
                    "taskId": src_id,
                }));
            };
            let on_target_created = |info: PromoteTargetCreatedInfo| {
                if info.is_remote {
                    let _ = set_active_remote_project_in_hub(
                        &self.inner.hub_dir,
                        &info.target_project_id,
                    );
                } else {
                    let _ =
                        set_active_hub_project_in_hub(&self.inner.hub_dir, &info.target_project_id);
                    (self.inner.ensure_watcher_for)(&info.target_root);
                    self.inner
                        .snapshot_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&info.target_root);
                }
                let mut ev = json!({
                    "type": "task.updated",
                    "root": info.target_root.to_string_lossy(),
                    "projectId": info.target_project_id,
                    "taskId": info.task_id,
                });
                if let Some(nid) = info.node_id
                    && let Some(obj) = ev.as_object_mut()
                {
                    obj.insert("nodeId".into(), json!(nid));
                }
                self.broadcast(ev);
            };

            let promoted = orchestrate_promote_general_task(
                OrchestratePromoteGeneralTaskInput {
                    source_root,
                    source_task_id: source_task_id.to_string(),
                    target_project_id,
                    title: body
                        .get("title")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    use_worktree: body.get("useWorktree").and_then(Value::as_bool),
                    branch_mode: None,
                    branch: None,
                    branch_source: None,
                    base_branch: None,
                    close_source: body.get("closeSource").and_then(Value::as_bool),
                    initial_prompt: body
                        .get("initialPrompt")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    runner_override,
                },
                OrchestratePromoteGeneralTaskDeps {
                    executor: &self.inner.executor,
                    node_tunnel: promote_bridge
                        .as_ref()
                        .map(|b| b as &dyn mgs_hub::promote::RemotePromoteBridge),
                    resolve_local_project: &resolve_local,
                    on_source_updated: Some(&on_source_updated),
                    on_target_created: Some(&on_target_created),
                },
            )
            .await?;

            if promoted.node_id.is_some() {
                let _ = set_active_remote_project_in_hub(&self.inner.hub_dir, &promoted.project_id);
            } else {
                self.inner
                    .snapshot_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&promoted.target_root);
            }
            let mut hub_ev = json!({
                "type": "hub.updated",
                "reason": "task.promoted",
                "projectId": promoted.project_id,
                "at": now_ms(),
            });
            if let Some(ref nid) = promoted.node_id
                && let Some(obj) = hub_ev.as_object_mut()
            {
                obj.insert("nodeId".into(), json!(nid));
            }
            self.broadcast(hub_ev);

            let mut out = json!({
                "projectId": promoted.project_id,
                "projectName": promoted.project_name,
                "detail": promoted.detail,
                "copiedPlan": promoted.copied_plan,
                "copiedAttachmentsCount": promoted.copied_attachments_count,
                "hasSummary": promoted.has_summary,
                "sourceClosed": promoted.source_closed,
                "dispatch": promoted.dispatch,
            });
            if let Some(obj) = out.as_object_mut() {
                if let Some(r) = promoted.source_close_skipped_reason {
                    obj.insert("sourceCloseSkippedReason".into(), json!(r));
                }
                if let Some(e) = promoted.source_update_error {
                    obj.insert("sourceUpdateError".into(), json!(e));
                }
                if let Some(e) = promoted.dispatch_error {
                    obj.insert("dispatchError".into(), json!(e));
                }
            }
            return Ok(json_response(out, StatusCode::CREATED));
        }

        // Elicitation response auto-routing across local vs remote nodes
        if *method == Method::POST
            && let Some(caps) = ELICIT_RESPOND_RE.captures(pathname)
            && let Some(tunnel) = &self.inner.node_tunnel
        {
            let run_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let elicitation_id = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            let project_param = query_param(url, "project")
                .or_else(|| header_str(headers, "x-mangosteen-project").map(ToString::to_string))
                .unwrap_or_default();
            let parsed_proj = parse_scoped_project_id(&project_param);
            let explicit_remote = Self::resolve_explicit_remote_node_id(headers, url)
                .or_else(|| parsed_proj.is_remote.then(|| parsed_proj.node_id.clone()));
            let is_local_pending = explicit_remote.is_none()
                && self
                    .inner
                    .executor
                    .list_pending_elicitations(None)
                    .iter()
                    .any(|i| i.elicitation_id == elicitation_id && i.run_id == run_id);
            let remote_node_id = if is_local_pending {
                None
            } else {
                explicit_remote
                    .or_else(|| tunnel.find_node_for_elicitation(elicitation_id))
                    .or_else(|| tunnel.find_node_for_run(run_id))
            };
            if let Some(nid) = remote_node_id
                && nid != LOCAL_NODE_ID
            {
                let rewritten_path = if parsed_proj.is_remote {
                    rewrite_scoped_project_path(url, &parsed_proj.local_project_id)
                } else {
                    strip_node_query(url)
                };
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &rewritten_path);
                tunnel_req.headers = headers_to_pairs(headers);
                tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
                let res = tunnel
                    .proxy_http(
                        &nid,
                        tunnel_req,
                        &rewritten_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            strip_project_header: parsed_proj.is_remote,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
        }

        Box::pin(self.handle_stage_5(method, url, headers, raw_body, req_ctx)).await
    }

    async fn handle_stage_5(
        &self,
        method: &Method,
        url: &Url,
        headers: &HeaderMap,
        raw_body: &[u8],
        req_ctx: ProjectApiRequestContext,
    ) -> MangosteenResult<Response> {
        let pathname = url.path();
        let is_local = req_ctx.is_local;

        // Project-scoped remote node proxy
        let project_param = query_param(url, "project")
            .or_else(|| header_str(headers, "x-mangosteen-project").map(ToString::to_string));
        if let Some(ref pp) = project_param
            && let Some(tunnel) = &self.inner.node_tunnel
        {
            let scoped = parse_scoped_project_id(pp);
            if scoped.is_remote {
                let rewritten_path = rewrite_scoped_project_path(url, &scoped.local_project_id);
                let mut tunnel_req = TunnelHttpRequest::new(method.as_str(), &rewritten_path);
                tunnel_req.headers = headers_to_pairs(headers);
                if !raw_body.is_empty() && *method != Method::GET && *method != Method::HEAD {
                    tunnel_req = tunnel_req.with_bytes_body(raw_body.to_vec());
                }

                if let Some(proxy_mgr) = &self.inner.remote_preview_proxy
                    && let Some(caps) = REMOTE_PREVIEW_TASK_RE.captures(pathname)
                {
                    let task_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    let is_preview_route = caps.get(2).map(|m| m.as_str()) == Some("preview");
                    if is_preview_route && *method == Method::DELETE {
                        proxy_mgr.close_for_task(
                            &scoped.node_id,
                            &scoped.local_project_id,
                            task_id,
                        );
                        let res = tunnel
                            .proxy_http(
                                &scoped.node_id,
                                tunnel_req,
                                &rewritten_path,
                                ProxyHttpOptions {
                                    is_local,
                                    strip_node_header: true,
                                    strip_project_header: true,
                                    ..Default::default()
                                },
                            )
                            .await?;
                        return tunnel_response_to_axum(res).await;
                    }
                    if (is_preview_route && (*method == Method::GET || *method == Method::POST))
                        || (!is_preview_route && *method == Method::GET)
                    {
                        let upstream = tunnel
                            .proxy_http(
                                &scoped.node_id,
                                tunnel_req,
                                &rewritten_path,
                                ProxyHttpOptions {
                                    is_local,
                                    strip_node_header: true,
                                    strip_project_header: true,
                                    ..Default::default()
                                },
                            )
                            .await?;
                        if !upstream.is_ok() {
                            return tunnel_response_to_axum(upstream).await;
                        }
                        let upstream_status =
                            StatusCode::from_u16(upstream.status).unwrap_or(StatusCode::OK);
                        let upstream_headers = upstream.headers.clone();
                        let bytes = upstream.bytes().await?;
                        if let Ok(mut parsed) = serde_json::from_slice::<Value>(&bytes)
                            && let Some(obj) = parsed.as_object_mut()
                            && let Some(prev_val) = obj.get("preview")
                            && prev_val.is_object()
                            && let Ok(prev_info) =
                                serde_json::from_value::<SandboxPreviewInfo>(prev_val.clone())
                            && let Ok(rewritten) = proxy_mgr.rewrite_preview_info(
                                &scoped.node_id,
                                &scoped.local_project_id,
                                task_id,
                                Some(prev_info),
                                header_str(headers, "host"),
                            )
                        {
                            obj.insert("preview".into(), json!(rewritten));
                            return Ok(json_response(parsed, upstream_status));
                        }
                        let mut hmap = HeaderMap::new();
                        for (k, v) in upstream_headers {
                            if let (Ok(name), Ok(val)) = (
                                HeaderName::from_bytes(k.as_bytes()),
                                HeaderValue::from_str(&v),
                            ) {
                                hmap.append(name, val);
                            }
                        }
                        let mut resp = Response::builder()
                            .status(upstream_status)
                            .header(CONTENT_TYPE, "application/json; charset=utf-8")
                            .body(Body::from(bytes))
                            .expect("valid proxy response");
                        *resp.headers_mut() = hmap;
                        return Ok(resp);
                    }
                }

                let res = tunnel
                    .proxy_http(
                        &scoped.node_id,
                        tunnel_req,
                        &rewritten_path,
                        ProxyHttpOptions {
                            is_local,
                            strip_node_header: true,
                            strip_project_header: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                return tunnel_response_to_axum(res).await;
            }
        }

        // Local project-scoped API dispatch
        let (target_root, _) = self.resolve_request_target(headers, url)?;
        if let Some(res) = handle_project_api(
            method,
            url,
            raw_body,
            &target_root,
            &self.inner.project_api_ctx,
            req_ctx,
        )
        .await?
        {
            return Ok(res);
        }

        Ok(json_response(
            json!({
                "error": {
                    "code": "not_found",
                    "message": format!("未知接口: {} {}", method.as_str(), pathname),
                }
            }),
            StatusCode::NOT_FOUND,
        ))
    }
}

pub(crate) fn build_inbox_from_values(
    general_workspace: Option<&Value>,
    projects: &[Value],
    active_runs: &[Value],
    pending_elicitations: &[Value],
) -> mgs_core::inbox_triage::InboxSnapshot {
    let gw_input = general_workspace.map(|gw| InboxGeneralWorkspaceInput {
        id: gw
            .get("id")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        name: gw
            .get("name")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        open_tasks: gw
            .get("openTasks")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default(),
    });
    let proj_inputs: Vec<InboxProjectInput> = projects
        .iter()
        .filter_map(|p| {
            let id = p.get("id")?.as_str()?.to_string();
            let name = p
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_string();
            let open_tasks = p
                .get("openTasks")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            Some(InboxProjectInput {
                id,
                name,
                node_id: p
                    .get("nodeId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                node_name: p
                    .get("nodeName")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                open_tasks,
            })
        })
        .collect();
    let run_inputs: Vec<InboxLiveRunInput> = active_runs
        .iter()
        .filter_map(|r| {
            Some(InboxLiveRunInput {
                status: r
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("running")
                    .to_string(),
                project_id: r
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                task_id: r.get("taskId")?.as_str()?.to_string(),
            })
        })
        .collect();
    let elicit_inputs: Vec<InboxElicitationInput> = pending_elicitations
        .iter()
        .filter_map(|e| {
            Some(InboxElicitationInput {
                project_id: e
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                task_id: e.get("taskId")?.as_str()?.to_string(),
            })
        })
        .collect();

    collect_inbox_tasks(
        Some(&InboxSourceStateInput {
            general_workspace: gw_input,
            projects: proj_inputs,
            active_runs: run_inputs,
            pending_elicitations: elicit_inputs,
        }),
        &BTreeMap::new(),
        &[],
    )
}
