use crate::bridge::{BridgeRouteMode, BridgeRouteRegistration, BridgeRouteSnapshot};
use crate::deeplink::{DeepLinkTarget, DeeplinkNotice};
use crate::editors::{
    detect_installed_editors, detect_wsl_distros, invalidate_wsl_distro_cache, launch_in_editor,
    launch_in_file_manager, launch_in_terminal, EditorEnvironmentInfo, OpenInEditorRequest,
};
use crate::hub_watcher::{emit_workspace_changed_and_badge, spawn_profile_watcher};
use crate::keychain::{delete_hub_password, has_hub_password, load_hub_password, store_hub_password};
use crate::profiles::{
    default_local_hub_port, default_local_profile_kind, default_local_profile_name, delete_profile,
    find_profile_by_runtime_id, matches_ssh_profile,
    matches_wsl_profile, normalize_hub_url, profile_url_port, save_config,
    should_bootstrap_default_local_profile, upsert_profile_with_meta, DesktopConfig, HubProfile,
    HubProfileKind, ProfileMetadataPatch,
};
use crate::provisioner::{
    bundled_seed_binary_path, check_desktop_update, cross_check_runtime_identity,
    detect_environment, find_local_mgs_binary, is_loopback_hub_url, parse_mobile_export_status_json,
    probe_hub_health, probe_hub_http, probe_local_cli_status, probe_ssh_cli_status,
    provision_local_mac_hub, provision_local_node, provision_or_migrate_ssh_runtime,
    provision_or_migrate_wsl_runtime, provision_or_upgrade_local_runtime, provision_ssh_hub,
    provision_ssh_node, provision_wsl_hub, provision_wsl_node, run_mobile_export_local,
    run_mobile_export_on_ssh, run_mobile_export_on_wsl, set_wsl_keepalive,
    sync_local_bundled_seed_on_startup, validate_port,
    validate_ssh_forward_spec, validate_ssh_target, validate_wsl_distro_name,
    wait_for_hub_probe_with_scope_local, wait_for_hub_reachable, wake_wsl_and_probe,
    CliStatusProbe, DesktopEnvironmentInfo, DesktopUpdateCheckResult, HttpHubProbe,
    HubBootstrapOptions, MobileExportScriptOptions, ProvisionResult, SshForwardSpec,
    WslKeepaliveStatus,
};
use crate::registry::{
    compute_deduplicated_badge_count, merge_workspace_items, merge_workspace_tasks, now_ms,
    ConnectionStatus, MobileExportStatus, WorkspaceElicitationItem, WorkspaceInboxTaskItem,
    WorkspaceSourceSnapshot,
};
use crate::tray::{refresh_tray_menu, show_main_window, update_tray_badge};
use crate::windows::{
    hide_quickbar, hide_tray_popover, register_quickbar_shortcut, show_quickbar,
};
use crate::{is_bundled_tauri_url, launcher_manage_url, launcher_url, DesktopAppState};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

#[derive(Debug, Clone)]
pub enum CallerOrigin {
    Bundled,
    Bridge(BridgeRouteSnapshot),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct NavigatePayload {
    pub view: Option<String>,
    pub settings_section: Option<String>,
    pub profile_id: Option<String>,
    pub runtime_id: Option<String>,
    pub generation: Option<u64>,
    pub mode: Option<String>,
    pub api_base_url: Option<String>,
    pub project: Option<String>,
    pub task: Option<String>,
}

impl NavigatePayload {
    pub fn inbox() -> Self {
        Self {
            view: Some("inbox".to_string()),
            ..Default::default()
        }
    }

    pub fn new_task() -> Self {
        Self {
            view: Some("new-task".to_string()),
            ..Default::default()
        }
    }

    pub fn settings_connections() -> Self {
        Self {
            view: Some("settings".to_string()),
            settings_section: Some("connections".to_string()),
            ..Default::default()
        }
    }

    pub fn workspace(
        profile_id: String,
        runtime_id: Option<String>,
        generation: u64,
        mode: BridgeRouteMode,
        api_base_url: String,
        project: Option<String>,
        task: Option<String>,
    ) -> Self {
        Self {
            view: Some("workspace".to_string()),
            settings_section: None,
            profile_id: Some(profile_id),
            runtime_id,
            generation: Some(generation),
            mode: Some(route_mode_str(mode).to_string()),
            api_base_url: Some(api_base_url),
            project,
            task,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnsureProfileBridgeResponse {
    pub profile_id: String,
    pub runtime_id: Option<String>,
    pub generation: u64,
    pub mode: String,
    pub api_base_url: String,
    pub status: ConnectionStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubProfileView {
    pub id: String,
    pub name: String,
    pub url: String,
    pub kind: HubProfileKind,
    pub wsl_distro: Option<String>,
    pub ssh_target: Option<String>,
    pub ssh_remote_port: Option<u16>,
    pub use_ssh_tunnel: bool,
    pub has_password: bool,
    pub is_active: bool,
    pub runtime_id: Option<String>,
    pub observed_runtime_id: Option<String>,
    pub include_in_workspace: bool,
    pub wsl_keepalive_enabled: bool,
    pub bridge_host: String,
    pub api_base_url: String,
    pub aggregated_api_base_url: String,
    pub connection_status: ConnectionStatus,
    pub last_seen_at: Option<u64>,
    pub last_error: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OobStateSnapshot {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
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

impl OobStateSnapshot {
    pub fn bootstrapping(message: impl Into<String>) -> Self {
        Self {
            state: "bootstrapping".to_string(),
            message: Some(message.into()),
        }
    }

    pub fn ready() -> Self {
        Self {
            state: "ready".to_string(),
            message: None,
        }
    }

    pub fn error(message: impl Into<String>) -> Self {
        Self {
            state: "error".to_string(),
            message: Some(message.into()),
        }
    }
}

pub fn initial_oob_state_for_config(cfg: &DesktopConfig) -> OobStateSnapshot {
    if cfg.profiles.is_empty() {
        OobStateSnapshot::bootstrapping("正在启动本机 Mangosteen 服务…")
    } else {
        OobStateSnapshot::ready()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub bridge_base_url: String,
    pub bridge_url: String,
    pub bridge_port: u16,
    pub active_profile_id: Option<String>,
    pub active_profile_name: Option<String>,
    pub active_hub_url: Option<String>,
    pub active_profile_kind: Option<HubProfileKind>,
    pub active_profile_uses_ssh_tunnel: bool,
    pub active_profile_is_local: bool,
    pub window_profile_id: Option<String>,
    pub window_runtime_id: Option<String>,
    pub window_mode: Option<String>,
    pub workspace_mode: bool,
    pub badge_managed_by_desktop: bool,
    pub native_watcher_notifications: bool,
    pub desktop_notifications_enabled: bool,
    pub close_to_tray: bool,
    pub preferred_editor: Option<String>,
    pub quick_bar_shortcut: String,
    pub oob_state: OobStateSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    pub sources: Vec<WorkspaceSourceSnapshot>,
    pub merged_tasks: Vec<WorkspaceInboxTaskItem>,
    pub merged_attention: Vec<WorkspaceInboxTaskItem>,
    pub merged_running: Vec<WorkspaceInboxTaskItem>,
    pub merged_elicitations: Vec<WorkspaceElicitationItem>,
    pub unjoined_profiles: Vec<HubProfileView>,
    pub active_profile_id: Option<String>,
    pub badge_count: u32,
    pub generated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinWorkspaceResponse {
    pub profile: HubProfileView,
    pub profiles: Vec<HubProfileView>,
    pub snapshot: WorkspaceSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveWorkspaceResponse {
    pub profiles: Vec<HubProfileView>,
    pub snapshot: WorkspaceSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetWslKeepaliveResponse {
    pub profile: HubProfileView,
    pub keepalive_status: WslKeepaliveStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubProbeResult {
    pub reachable: bool,
    pub authenticated: bool,
    pub auth_required: bool,
    pub hub_version: Option<String>,
    pub runtime_id: Option<String>,
    pub capabilities: Vec<String>,
    pub supports_scope_local: bool,
    pub cli_runtime_id: Option<String>,
    pub identity_mismatch: bool,
    pub duplicate_profile_id: Option<String>,
    pub duplicate_profile_name: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProfileInput {
    pub id: Option<String>,
    pub name: String,
    pub url: String,
    pub password: Option<String>,
    pub clear_password: Option<bool>,
    pub activate: Option<bool>,
    pub kind: Option<HubProfileKind>,
    pub wsl_distro: Option<String>,
    pub ssh_target: Option<String>,
    pub ssh_remote_port: Option<u16>,
    pub use_ssh_tunnel: Option<bool>,
    pub include_in_workspace: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectWslProfileInput {
    pub distro: String,
    pub port: Option<u16>,
    pub name: Option<String>,
    pub join_workspace: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickProjectOption {
    pub profile_id: String,
    pub runtime_id: Option<String>,
    pub profile_name: String,
    pub generation: u64,
    pub id: String,
    pub name: String,
    pub root: String,
    pub node_id: String,
    pub node_name: Option<String>,
    pub online: bool,
    pub stale: bool,
    pub is_general: bool,
    pub is_local_host: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickProjectsResponse {
    pub connected: bool,
    pub online_source_count: usize,
    pub total_source_count: usize,
    pub hub_name: Option<String>,
    pub active_profile_id: Option<String>,
    pub active_project_id: Option<String>,
    pub default_general_profile_id: Option<String>,
    pub projects: Vec<QuickProjectOption>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineAttachmentInput {
    pub file_name: String,
    pub mime_type: String,
    pub base64: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickDispatchInput {
    pub profile_id: String,
    pub runtime_id: Option<String>,
    pub generation: Option<u64>,
    pub project_id: String,
    pub node_id: Option<String>,
    pub prompt: String,
    pub mode: Option<String>,
    pub attachment: Option<InlineAttachmentInput>,
    pub open_main_window: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickDispatchResult {
    pub profile_id: String,
    pub runtime_id: String,
    pub task_id: String,
    pub project_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraySnapshot {
    pub connected: bool,
    pub online_source_count: usize,
    pub total_source_count: usize,
    pub hub_name: Option<String>,
    pub hub_url: Option<String>,
    pub badge_count: u32,
    pub sources: Vec<WorkspaceSourceSnapshot>,
    pub tasks: Vec<WorkspaceInboxTaskItem>,
    pub elicitations: Vec<WorkspaceElicitationItem>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerElicitationInput {
    pub profile_id: String,
    pub runtime_id: Option<String>,
    pub generation: Option<u64>,
    pub project_id: Option<String>,
    pub task_id: Option<String>,
    pub run_id: String,
    pub elicitation_id: String,
    pub action: String,
    pub content: Option<Value>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnswerElicitationResult {
    pub ok: bool,
    pub conflict: bool,
    pub unknown_outcome: bool,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionWslHubInput {
    pub distro: String,
    pub port: Option<u16>,
    pub name: Option<String>,
    pub allow_download: Option<bool>,
    pub join_workspace: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionSshHubInput {
    pub ssh_target: String,
    pub name: Option<String>,
    pub remote_port: Option<u16>,
    pub use_tunnel: Option<bool>,
    pub join_workspace: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionWslNodeInput {
    pub distro: String,
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
    #[serde(default)]
    pub allow_insecure_lan: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionSshNodeInput {
    pub ssh_target: String,
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
    #[serde(default)]
    pub allow_insecure_lan: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionLocalNodeInput {
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
    #[serde(default)]
    pub allow_insecure_lan: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionHubResponse {
    pub provision: ProvisionResult,
    pub profile: HubProfileView,
    pub profiles: Vec<HubProfileView>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshForwardInput {
    pub ssh_target: String,
    pub remote_host: Option<String>,
    pub remote_port: Option<u16>,
    pub local_port: Option<u16>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateDeviceRuntimeInput {
    pub kind: String,
    pub wsl_distro: Option<String>,
    pub ssh_target: Option<String>,
    pub port: Option<u16>,
    pub use_tunnel: Option<bool>,
    pub name: Option<String>,
    pub join_workspace: Option<bool>,
    pub migrate_legacy_node: Option<bool>,
    pub enable_mobile_export: Option<bool>,
    pub allow_insecure_lan: Option<bool>,
    pub ssh_forward: Option<SshForwardInput>,
    pub enable_wsl_keepalive: Option<bool>,
    pub force_upgrade: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRuntimeProvisionResponse {
    pub profile: HubProfileView,
    pub profiles: Vec<HubProfileView>,
    pub snapshot: WorkspaceSnapshot,
    pub provision: ProvisionResult,
    pub keepalive_status: Option<WslKeepaliveStatus>,
    pub keepalive_error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetMobileExportInput {
    pub profile_id: String,
    pub enabled: bool,
    pub hub_url: Option<String>,
    pub node_id: Option<String>,
    pub token: Option<String>,
    pub allow_insecure_lan: Option<bool>,
    pub ssh_forward: Option<SshForwardInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetMobileExportResponse {
    pub profile: HubProfileView,
    pub mobile_export_status: MobileExportStatus,
    pub snapshot: WorkspaceSnapshot,
    pub logs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedMigrateDeviceInput {
    pub kind: HubProfileKind,
    pub wsl_distro: Option<String>,
    pub ssh_target: Option<String>,
    pub port: u16,
    pub use_tunnel: bool,
    pub display_name: String,
    pub join_workspace: bool,
    pub enable_wsl_keepalive: bool,
    pub bootstrap_options: HubBootstrapOptions,
}

pub fn validate_migrate_device_input(
    input: &MigrateDeviceRuntimeInput,
) -> Result<ValidatedMigrateDeviceInput, String> {
    let port = validate_port(input.port.unwrap_or(4318), "服务端口")?;
    let ssh_forward: Option<SshForwardSpec> = match input.ssh_forward {
        Some(ref sf) => Some(validate_ssh_forward_spec(
            &sf.ssh_target,
            sf.remote_host.as_deref(),
            sf.remote_port,
            sf.local_port,
        )?),
        None => None,
    };
    let migrate_legacy_node = input.migrate_legacy_node.unwrap_or(true);
    let enable_mobile_export = input.enable_mobile_export.unwrap_or(true);
    let allow_insecure_lan = input.allow_insecure_lan.unwrap_or(false);
    let force_upgrade = input.force_upgrade.unwrap_or(false);
    let join_workspace = input.join_workspace.unwrap_or(true);
    let custom_name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    match input.kind.trim() {
        "local_wsl" => {
            let raw_distro = input
                .wsl_distro
                .as_deref()
                .ok_or_else(|| "WSL 迁移必须指定 wslDistro".to_string())?;
            let distro = validate_wsl_distro_name(raw_distro)?;
            let display_name = custom_name.unwrap_or_else(|| format!("本机 WSL ({distro})"));
            Ok(ValidatedMigrateDeviceInput {
                kind: HubProfileKind::LocalWsl,
                wsl_distro: Some(distro),
                ssh_target: None,
                port,
                use_tunnel: false,
                display_name,
                join_workspace,
                enable_wsl_keepalive: input.enable_wsl_keepalive.unwrap_or(false),
                bootstrap_options: HubBootstrapOptions {
                    host: "127.0.0.1".to_string(),
                    port,
                    force_upgrade,
                    migrate_legacy_node,
                    enable_mobile_export,
                    allow_insecure_lan,
                    ssh_forward,
                    preserve_existing_bind: false,
                },
            })
        }
        "remote_ssh" => {
            let raw_target = input
                .ssh_target
                .as_deref()
                .ok_or_else(|| "SSH 迁移必须指定 sshTarget".to_string())?;
            let ssh_target = validate_ssh_target(raw_target)?;
            let use_tunnel = input.use_tunnel.unwrap_or(true);
            let bind_host = if use_tunnel { "127.0.0.1" } else { "0.0.0.0" };
            let display_name = custom_name.unwrap_or_else(|| format!("SSH · {ssh_target}"));
            Ok(ValidatedMigrateDeviceInput {
                kind: HubProfileKind::RemoteSsh,
                wsl_distro: None,
                ssh_target: Some(ssh_target),
                port,
                use_tunnel,
                display_name,
                join_workspace,
                enable_wsl_keepalive: false,
                bootstrap_options: HubBootstrapOptions {
                    host: bind_host.to_string(),
                    port,
                    force_upgrade,
                    migrate_legacy_node,
                    enable_mobile_export,
                    allow_insecure_lan,
                    ssh_forward,
                    preserve_existing_bind: false,
                },
            })
        }
        other => Err(format!(
            "不支持的迁移设备类型「{other}」，仅支持 local_wsl 或 remote_ssh"
        )),
    }
}

pub fn validate_set_mobile_export_input(
    input: &SetMobileExportInput,
) -> Result<(String, MobileExportScriptOptions), String> {
    let profile_id = input.profile_id.trim().to_string();
    if profile_id.is_empty() {
        return Err("缺少目标设备配置 ID (profileId)".to_string());
    }
    let ssh_forward = match input.ssh_forward {
        Some(ref sf) => Some(validate_ssh_forward_spec(
            &sf.ssh_target,
            sf.remote_host.as_deref(),
            sf.remote_port,
            sf.local_port,
        )?),
        None => None,
    };
    let opts = MobileExportScriptOptions {
        enabled: input.enabled,
        hub_url: input.hub_url.clone(),
        node_id: input.node_id.clone(),
        token: input.token.clone(),
        allow_insecure_lan: input.allow_insecure_lan.unwrap_or(false),
        ssh_forward,
    };
    // Validate script options early (checks credentials pairing, URL, nodeId, insecure LAN opt-in).
    let _ = crate::provisioner::build_mobile_export_script(&opts)?;
    Ok((profile_id, opts))
}

// ---------- Origin Validation & Identity Helpers ----------

pub fn is_profile_local_hub(profile: &HubProfile) -> bool {
    profile.kind != HubProfileKind::RemoteSsh
        && !profile.use_ssh_tunnel
        && is_loopback_hub_url(&profile.url)
}

fn require_bundled_origin(window: &WebviewWindow) -> Result<(), String> {
    let url = window
        .url()
        .map_err(|_| "无法验证当前窗口来源".to_string())?;
    if !is_bundled_tauri_url(&url) {
        return Err("安全限制：仅应用内置页面可调用此敏感桌面命令".to_string());
    }
    Ok(())
}

fn resolve_caller_origin(
    window: &WebviewWindow,
    state: &DesktopAppState,
) -> Result<CallerOrigin, String> {
    let url = window
        .url()
        .map_err(|_| "无法验证当前窗口来源".to_string())?;
    if is_bundled_tauri_url(&url) {
        return Ok(CallerOrigin::Bundled);
    }
    if let Some(route) = state.bridge.resolve_window_route(&url) {
        return Ok(CallerOrigin::Bridge(route));
    }
    Err("安全限制：仅 Mangosteen 桌面端受信任页面可调用此命令".to_string())
}

/// Validates target `(profile_id, runtime_id)` against the calling window's origin.
/// Detail pages are locked strictly to their own bound bridge host and can NEVER target another profile.
pub fn validate_detail_window_target(
    caller: &CallerOrigin,
    requested_profile_id: Option<&str>,
    requested_runtime_id: Option<&str>,
) -> Result<(Option<String>, Option<String>), String> {
    let clean_pid = requested_profile_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let clean_rt = requested_runtime_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    match caller {
        CallerOrigin::Bundled => Ok((clean_pid, clean_rt)),
        CallerOrigin::Bridge(route) => {
            if let Some(ref pid) = clean_pid {
                if pid != &route.profile_id {
                    return Err("安全限制：设备详情页禁止访问或切换至其他设备配置".to_string());
                }
            }
            if let Some(ref rt) = clean_rt {
                if route
                    .runtime_id
                    .as_deref()
                    .is_none_or(|bound| !bound.eq_ignore_ascii_case(rt))
                {
                    return Err("安全限制：设备详情页禁止指定其他运行时身份".to_string());
                }
            }
            Ok((Some(route.profile_id.clone()), route.runtime_id.clone()))
        }
    }
}

pub fn should_ignore_detail_badge_override(
    caller_is_bundled: bool,
    has_joined_workspace: bool,
) -> bool {
    has_joined_workspace && !caller_is_bundled
}

fn same_url_origin(a: &str, b: &str) -> bool {
    let (Ok(ua), Ok(ub)) = (Url::parse(a), Url::parse(b)) else {
        return false;
    };
    ua.scheme().eq_ignore_ascii_case(ub.scheme())
        && ua.host_str().map(str::to_ascii_lowercase) == ub.host_str().map(str::to_ascii_lowercase)
        && ua.port_or_known_default() == ub.port_or_known_default()
}

fn apply_bearer_and_origin(
    mut req: reqwest::RequestBuilder,
    base_url: &str,
    bearer_token: Option<&str>,
) -> reqwest::RequestBuilder {
    if let Ok(parsed) = Url::parse(base_url) {
        if let Some(host) = parsed.host_str() {
            let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
            req = req.header(
                "Origin",
                format!("{}://{}{}", parsed.scheme(), host, port_part),
            );
        }
    }
    if let Some(token) = bearer_token.filter(|t| !t.is_empty()) {
        req = req.header("Authorization", format!("Bearer {token}"));
    }
    req
}

fn parse_route_mode(_raw: Option<&str>) -> BridgeRouteMode {
    // Legacy aggregated mode removed: every desktop bridge route enforces local-scoped Runtime semantics.
    BridgeRouteMode::Local
}

pub fn route_mode_str(mode: BridgeRouteMode) -> &'static str {
    match mode {
        BridgeRouteMode::Local => "local",
        BridgeRouteMode::Aggregated => "aggregated",
    }
}

pub fn parse_project_and_task_from_route(route: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(raw) = route.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, None);
    };
    let Some((_, query)) = raw.split_once('?') else {
        return (None, None);
    };
    let mut project = None;
    let mut task = None;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        let clean = v.trim();
        if clean.is_empty() {
            continue;
        }
        match k.as_ref() {
            "project" if project.is_none() => project = Some(clean.to_string()),
            "task" if task.is_none() => task = Some(clean.to_string()),
            _ => {}
        }
    }
    (project, task)
}

pub fn take_pending_navigation_from(
    pending: &Mutex<Option<NavigatePayload>>,
    main_ui_mounted: &AtomicBool,
    is_main_window: bool,
) -> Option<NavigatePayload> {
    if is_main_window {
        main_ui_mounted.store(true, Ordering::Relaxed);
    }
    pending.lock().unwrap().take()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityCheckOutcome {
    Verified(String),
    UpgradeRequired(String),
    DuplicateRuntime {
        existing_profile_id: String,
        existing_profile_name: String,
        runtime_id: String,
    },
    IdentityMismatch {
        observed_runtime_id: Option<String>,
        message: String,
    },
}

/// Pure identity & capability verification policy shared by join, rebind, and probe commands.
pub fn evaluate_identity_and_capability(
    cfg: &DesktopConfig,
    profile: &HubProfile,
    http_probe: &HttpHubProbe,
    cli_probe: Option<&CliStatusProbe>,
    allow_rebind: bool,
) -> IdentityCheckOutcome {
    if !http_probe.supports_scope_local() {
        return IdentityCheckOutcome::UpgradeRequired(
            "该服务未声明 scope-local 能力，暂不支持加入多设备工作空间，请先升级服务或使用「打开原聚合视图」".to_string(),
        );
    }

    let expected_port = if profile.kind == HubProfileKind::RemoteSsh && profile.use_ssh_tunnel {
        profile.ssh_remote_port.unwrap_or(4318)
    } else {
        profile_url_port(&profile.url)
    };

    let verified_rt = match cross_check_runtime_identity(
        cli_probe,
        expected_port,
        http_probe.runtime_id.as_deref(),
    ) {
        Ok(Some(rid)) => rid,
        Ok(None) => {
            return IdentityCheckOutcome::IdentityMismatch {
                observed_runtime_id: None,
                message: "目标服务未返回 runtimeId，无法完成设备身份绑定".to_string(),
            };
        }
        Err(msg) => {
            return IdentityCheckOutcome::IdentityMismatch {
                observed_runtime_id: http_probe.runtime_id.clone(),
                message: msg,
            };
        }
    };

    if let Some(dup) = find_profile_by_runtime_id(cfg, &verified_rt, Some(&profile.id)) {
        return IdentityCheckOutcome::DuplicateRuntime {
            existing_profile_id: dup.id.clone(),
            existing_profile_name: dup.name.clone(),
            runtime_id: verified_rt,
        };
    }

    if !allow_rebind {
        if let Some(ref bound) = profile.runtime_id {
            if !bound.eq_ignore_ascii_case(&verified_rt) {
                return IdentityCheckOutcome::IdentityMismatch {
                    observed_runtime_id: Some(verified_rt.clone()),
                    message: format!(
                        "设备身份不匹配：已绑定 {bound}，当前目标返回 {verified_rt}。请前往连接管理显式重新绑定。"
                    ),
                };
            }
        }
    }

    IdentityCheckOutcome::Verified(verified_rt)
}

/// Enforces M2 bound-identity check even when opening `BridgeRouteMode::Aggregated` (legacy view).
/// Unbound legacy profiles (`profile.runtime_id == None`) remain allowed to open legacy aggregated view,
/// whereas a profile already bound to a `runtimeId` MUST block all operations if the observed target mismatches.
pub fn check_aggregated_mode_bound_identity(
    profile: &HubProfile,
    http_probe: &HttpHubProbe,
    cli_probe: Option<&CliStatusProbe>,
) -> Result<(), (Option<String>, String)> {
    let Some(ref bound) = profile.runtime_id else {
        return Ok(());
    };
    let expected_port = if profile.kind == HubProfileKind::RemoteSsh && profile.use_ssh_tunnel {
        profile.ssh_remote_port.unwrap_or(4318)
    } else {
        profile_url_port(&profile.url)
    };
    let verified_rt = cross_check_runtime_identity(
        cli_probe,
        expected_port,
        http_probe.runtime_id.as_deref(),
    )
    .map_err(|msg| (http_probe.runtime_id.clone(), msg))?;

    match verified_rt {
        Some(obs) if bound.eq_ignore_ascii_case(&obs) => Ok(()),
        Some(obs) => Err((
            Some(obs.clone()),
            format!(
                "设备身份不匹配：已绑定 {bound}，当前目标返回 {obs}。已阻断打开操作，请前往连接管理显式重新绑定。"
            ),
        )),
        None => Err((
            None,
            format!(
                "设备身份校验失败：已绑定 {bound}，但当前目标未上报 runtimeId，已阻断打开操作，请前往连接管理显式重新绑定。"
            ),
        )),
    }
}

pub fn classify_elicitation_http_response(
    status: u16,
    body_text: &str,
) -> Result<AnswerElicitationResult, String> {
    if (200..300).contains(&status) {
        return Ok(AnswerElicitationResult {
            ok: true,
            conflict: false,
            unknown_outcome: false,
            message: None,
        });
    }
    let lower = body_text.to_ascii_lowercase();
    if status == 409
        || status == 404
        || lower.contains("revision_conflict")
        || lower.contains("already")
        || lower.contains("expired")
        || lower.contains("not_found")
    {
        return Ok(AnswerElicitationResult {
            ok: false,
            conflict: true,
            unknown_outcome: false,
            message: Some("该确认项已在其他端处理，已刷新状态".to_string()),
        });
    }
    Err(format!("提交确认失败 (HTTP {status})：{body_text}"))
}

fn build_profile_view_from(
    config_dir: &std::path::Path,
    registry: &crate::registry::ConnectionRegistry,
    bridge: &crate::bridge::BridgeState,
    cfg: &DesktopConfig,
    p: &HubProfile,
) -> HubProfileView {
    let meta = registry.get_meta(&p.id);
    let connection_status = meta
        .as_ref()
        .map(|m| m.status)
        .unwrap_or(if p.include_in_workspace {
            ConnectionStatus::Connecting
        } else {
            ConnectionStatus::Idle
        });
    HubProfileView {
        id: p.id.clone(),
        name: p.name.clone(),
        url: p.url.clone(),
        kind: p.kind.clone(),
        wsl_distro: p.wsl_distro.clone(),
        ssh_target: p.ssh_target.clone(),
        ssh_remote_port: p.ssh_remote_port,
        use_ssh_tunnel: p.use_ssh_tunnel,
        has_password: has_hub_password(config_dir, &p.id),
        is_active: cfg.active_profile_id.as_deref() == Some(p.id.as_str()),
        runtime_id: meta
            .as_ref()
            .and_then(|m| m.runtime_id.clone())
            .or_else(|| p.runtime_id.clone()),
        observed_runtime_id: meta.as_ref().and_then(|m| m.observed_runtime_id.clone()),
        include_in_workspace: p.include_in_workspace,
        wsl_keepalive_enabled: p.wsl_keepalive_enabled,
        bridge_host: bridge.planned_host_with_port(
            &p.id,
            BridgeRouteMode::Local,
            p.fallback_bridge_port,
        ),
        api_base_url: bridge.api_base_url_for(&p.id, BridgeRouteMode::Local),
        aggregated_api_base_url: bridge.api_base_url_for(&p.id, BridgeRouteMode::Aggregated),
        connection_status,
        last_seen_at: meta.as_ref().and_then(|m| m.last_seen_at),
        last_error: meta.as_ref().and_then(|m| m.error.clone()),
        created_at: p.created_at,
        updated_at: p.updated_at,
    }
}

fn build_profile_view(
    state: &DesktopAppState,
    cfg: &DesktopConfig,
    p: &HubProfile,
) -> HubProfileView {
    build_profile_view_from(&state.config_dir, &state.registry, &state.bridge, cfg, p)
}

fn build_profile_views(state: &DesktopAppState) -> Vec<HubProfileView> {
    let cfg = state.config.lock().unwrap().clone();
    cfg.profiles
        .iter()
        .map(|p| build_profile_view(state, &cfg, p))
        .collect()
}

fn build_workspace_snapshot_from(
    config_dir: &std::path::Path,
    registry: &crate::registry::ConnectionRegistry,
    bridge: &crate::bridge::BridgeState,
    cfg: DesktopConfig,
) -> WorkspaceSnapshot {
    let sources = registry.build_joined_source_snapshots(&cfg, bridge);
    let merged_tasks = merge_workspace_tasks(&sources);
    let (merged_attention, merged_running, merged_elicitations) = merge_workspace_items(&sources);
    let badge_count = compute_deduplicated_badge_count(&sources);
    let unjoined_profiles = cfg
        .profiles
        .iter()
        .filter(|p| !p.include_in_workspace)
        .map(|p| build_profile_view_from(config_dir, registry, bridge, &cfg, p))
        .collect();
    WorkspaceSnapshot {
        sources,
        merged_tasks,
        merged_attention,
        merged_running,
        merged_elicitations,
        unjoined_profiles,
        active_profile_id: cfg.active_profile_id,
        badge_count,
        generated_at: now_ms(),
    }
}

fn build_workspace_snapshot(state: &DesktopAppState) -> WorkspaceSnapshot {
    let cfg = state.config.lock().unwrap().clone();
    build_workspace_snapshot_from(&state.config_dir, &state.registry, &state.bridge, cfg)
}

/// Resolves an effective loopback/direct URL for `profile` WITHOUT disturbing any other profile's SSH tunnel!
/// SSH tunnel failures NEVER fall back to bare `profile.url`.
pub async fn resolve_effective_profile_url(
    state: &DesktopAppState,
    profile: &HubProfile,
    ephemeral_slot: Option<&str>,
) -> Result<String, String> {
    if profile.kind == HubProfileKind::RemoteSsh && profile.use_ssh_tunnel {
        let Some(ssh_target) = profile.ssh_target.clone() else {
            return Err("该 SSH 隧道配置缺少 SSH 主机信息".to_string());
        };
        let remote_port = profile.ssh_remote_port.unwrap_or(4318);
        let tunnel_mgr = state.ssh_tunnel.clone();
        let slot_key = ephemeral_slot
            .map(ToString::to_string)
            .unwrap_or_else(|| profile.id.clone());
        return tauri::async_runtime::spawn_blocking(move || {
            tunnel_mgr.ensure_tunnel(&slot_key, &ssh_target, remote_port)
        })
        .await
        .map_err(|e| format!("SSH 隧道任务异常: {e}"))?;
    }
    Ok(profile.url.clone())
}

async fn probe_profile_cli_and_http(
    state: &DesktopAppState,
    profile: &HubProfile,
    bearer: Option<&str>,
    ephemeral_tunnel_slot: Option<&str>,
) -> Result<(String, HttpHubProbe, Option<CliStatusProbe>), String> {
    let effective_url = resolve_effective_profile_url(state, profile, ephemeral_tunnel_slot).await?;

    if profile.kind == HubProfileKind::LocalWsl {
        if let Some(ref distro) = profile.wsl_distro {
            let (http_probe, cli_probe, wake_err) =
                wake_wsl_and_probe(distro, &effective_url, bearer, true).await;
            let mut probe = http_probe;
            if !probe.reachable && wake_err.is_some() {
                probe.error = wake_err;
            }
            return Ok((effective_url, probe, cli_probe));
        }
    }

    let http_probe = probe_hub_http(&effective_url, bearer).await;
    let cli_probe = if http_probe.reachable {
        match profile.kind {
            HubProfileKind::RemoteSsh => {
                if let Some(target) = profile.ssh_target.clone() {
                    tauri::async_runtime::spawn_blocking(move || probe_ssh_cli_status(&target))
                        .await
                        .ok()
                        .and_then(Result::ok)
                } else {
                    None
                }
            }
            HubProfileKind::LocalMac | HubProfileKind::LocalWindows => {
                tauri::async_runtime::spawn_blocking(probe_local_cli_status)
                    .await
                    .ok()
                    .and_then(Result::ok)
            }
            _ => None,
        }
    } else {
        None
    };

    Ok((effective_url, http_probe, cli_probe))
}

/// Dispatches in-place navigation to the bundled single-app `"main"` window via `desktop:navigate`.
/// Never navigates `"main"` away from `launcher_url()` to a remote bridge page; only falls back to
/// `win.navigate(fallback_url)` (after storing `pending_navigation`) if `"main"` somehow isn't on a bundled URL.
pub fn dispatch_main_navigation(
    app: &AppHandle,
    state: &DesktopAppState,
    payload: NavigatePayload,
    fallback_url: Url,
) -> Result<(), String> {
    let Some(win) = app.get_webview_window("main") else {
        *state.pending_navigation.lock().unwrap() = Some(payload);
        return Ok(());
    };
    let on_bundled = win.url().ok().is_some_and(|u| is_bundled_tauri_url(&u));
    if on_bundled {
        if !state.main_ui_mounted.load(Ordering::Relaxed) {
            *state.pending_navigation.lock().unwrap() = Some(payload.clone());
        } else {
            *state.pending_navigation.lock().unwrap() = None;
        }
        let _ = app.emit_to("main", "desktop:navigate", &payload);
        Ok(())
    } else {
        state.main_ui_mounted.store(false, Ordering::Relaxed);
        *state.pending_navigation.lock().unwrap() = Some(payload);
        win.navigate(fallback_url)
            .map_err(|e| format!("返回应用主界面失败: {e}"))
    }
}

/// Ensures the target profile's SSH tunnel / WSL wakeup + bound `runtimeId` identity & capability verification
/// + local path-routed bridge registration are live, returning the bridge metadata without navigating any window.
pub async fn ensure_profile_bridge_route_inner(
    state: &DesktopAppState,
    profile_id: &str,
    mode: BridgeRouteMode,
    notify_app: Option<&AppHandle>,
) -> Result<EnsureProfileBridgeResponse, String> {
    let profile = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.id == profile_id)
            .cloned()
            .ok_or_else(|| "未找到目标 Hub 配置".to_string())?
    };

    let meta = state.registry.get_meta(profile_id);
    if let Some(ref m) = meta {
        if m.status == ConnectionStatus::IdentityMismatch {
            return Err("该设备存在身份校验冲突，已阻断打开，请先在连接管理重新绑定".to_string());
        }
        if m.status == ConnectionStatus::UpgradeRequired {
            return Err("目标服务版本不兼容（缺少 scope-local 能力），请升级至最新 Mangosteen Hub".to_string());
        }
    }

    let can_reuse_existing = meta
        .as_ref()
        .is_none_or(|m| m.status == ConnectionStatus::Online);

    let current_bearer = load_hub_password(&state.config_dir, &profile.id);
    let route_snap = if can_reuse_existing {
        state
            .bridge
            .route_for(profile_id, mode)
            .filter(|existing| existing.bearer_token == current_bearer)
    } else {
        None
    };

    let route_snap = if let Some(existing) = route_snap {
        existing
    } else {
        // On-demand route registration (for unjoined profiles, offline retries, or explicit legacy aggregated view).
        let bearer = current_bearer;
        let (effective_url, http_probe, cli_probe) =
            probe_profile_cli_and_http(state, &profile, bearer.as_deref(), None).await?;
        if !http_probe.reachable {
            return Err(http_probe
                .error
                .unwrap_or_else(|| "无法连接到目标设备".to_string()));
        }
        if http_probe.auth_required && !http_probe.authenticated {
            return Err(http_probe
                .error
                .unwrap_or_else(|| "访问密码无效，请先在连接管理更新密码".to_string()));
        }

        let resolved_runtime_id;

        if mode == BridgeRouteMode::Local {
            let cfg_snap = state.config.lock().unwrap().clone();
            match evaluate_identity_and_capability(
                &cfg_snap,
                &profile,
                &http_probe,
                cli_probe.as_ref(),
                false,
            ) {
                IdentityCheckOutcome::Verified(rt) => {
                    resolved_runtime_id = Some(rt.clone());
                    let mut cfg_mut = state.config.lock().unwrap();
                    if let Some(p) = cfg_mut.profiles.iter_mut().find(|p| p.id == profile.id) {
                        if p.runtime_id.is_none() {
                            p.runtime_id = Some(rt);
                            let _ = save_config(&state.config_dir, &cfg_mut);
                        }
                    }
                }
                IdentityCheckOutcome::UpgradeRequired(msg) => {
                    return Err(msg);
                }
                IdentityCheckOutcome::DuplicateRuntime {
                    existing_profile_name,
                    ..
                } => {
                    return Err(format!(
                        "该设备已绑定到已有配置「{existing_profile_name}」，请直接使用已有连接"
                    ));
                }
                IdentityCheckOutcome::IdentityMismatch {
                    observed_runtime_id,
                    message,
                } => {
                    let cur_gen = state.registry.current_generation(&profile.id);
                    state
                        .bridge
                        .revoke_profile(&profile.id, cur_gen.saturating_add(1));
                    state.registry.mark_identity_mismatch(
                        &profile.id,
                        cur_gen,
                        observed_runtime_id,
                        message.clone(),
                    );
                    if let Some(app) = notify_app {
                        emit_workspace_changed_and_badge(app);
                    }
                    return Err(message);
                }
            }
        } else {
            return Err("不再支持旧版聚合模式，请使用最新 Mangosteen Hub 直连".to_string());
        }

        let generation = state.registry.current_generation(&profile.id).max(1);
        let registered = state
            .bridge
            .register_route(BridgeRouteRegistration {
                profile_id: profile.id.clone(),
                profile_name: profile.name.clone(),
                runtime_id: resolved_runtime_id,
                generation,
                mode,
                base_url: effective_url,
                bearer_token: bearer,
                fallback_port: profile.fallback_bridge_port,
            })
            .await?;

        if state.bridge.strategy == crate::bridge::BridgeRoutingStrategy::PerProfilePortFallback
            && mode == BridgeRouteMode::Local
            && profile.fallback_bridge_port != Some(registered.port)
        {
            let mut cfg_mut = state.config.lock().unwrap();
            if let Some(p) = cfg_mut.profiles.iter_mut().find(|p| p.id == profile.id) {
                p.fallback_bridge_port = Some(registered.port);
                let _ = save_config(&state.config_dir, &cfg_mut);
            }
        }
        registered
    };

    let status = match state
        .registry
        .get_meta(&route_snap.profile_id)
        .map(|m| m.status)
    {
        Some(ConnectionStatus::UpgradeRequired) if mode == BridgeRouteMode::Aggregated => {
            ConnectionStatus::UpgradeRequired
        }
        _ => ConnectionStatus::Online,
    };

    Ok(EnsureProfileBridgeResponse {
        profile_id: route_snap.profile_id.clone(),
        runtime_id: route_snap.runtime_id.clone(),
        generation: route_snap.generation,
        mode: route_mode_str(route_snap.mode).to_string(),
        api_base_url: state
            .bridge
            .api_base_url_for(&route_snap.profile_id, route_snap.mode),
        status,
    })
}

/// Ensures the profile's path-routed bridge is live and navigates `"main"` in-place via `desktop:navigate`
/// without ever jumping the WebView away from `launcher_url()`.
pub async fn open_profile_in_main(
    app: &AppHandle,
    state: &DesktopAppState,
    profile_id: &str,
    mode: BridgeRouteMode,
    project: Option<String>,
    task: Option<String>,
) -> Result<EnsureProfileBridgeResponse, String> {
    let ensured = ensure_profile_bridge_route_inner(state, profile_id, mode, Some(app)).await?;

    // Update `active_profile_id` strictly as "last viewed" record.
    let cfg_clone = {
        let mut cfg = state.config.lock().unwrap();
        if cfg.profiles.iter().any(|p| p.id == profile_id) {
            cfg.active_profile_id = Some(profile_id.to_string());
            let _ = save_config(&state.config_dir, &cfg);
        }
        cfg.clone()
    };
    refresh_tray_menu(app, &cfg_clone);

    hide_quickbar(app);
    hide_tray_popover(app);
    show_main_window(app);

    let payload = NavigatePayload::workspace(
        ensured.profile_id.clone(),
        ensured.runtime_id.clone(),
        ensured.generation,
        mode,
        ensured.api_base_url.clone(),
        project,
        task,
    );
    dispatch_main_navigation(app, state, payload, launcher_url())?;
    Ok(ensured)
}

// ---------- Basic Info & Profile Management Commands ----------

#[tauri::command]
pub async fn desktop_get_info(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<DesktopInfo, String> {
    let cfg = state.config.lock().unwrap().clone();
    let has_joined = cfg.profiles.iter().any(|p| p.include_in_workspace);
    let caller = resolve_caller_origin(&window, &state).ok();

    let (window_route, window_mode) = match caller {
        Some(CallerOrigin::Bridge(route)) => {
            let mode_str = match route.mode {
                BridgeRouteMode::Local => "local",
                BridgeRouteMode::Aggregated => "aggregated",
            };
            (Some(route), Some(mode_str.to_string()))
        }
        Some(CallerOrigin::Bundled) => (None, Some("bundled".to_string())),
        None => (None, None),
    };

    // When called from a detail page, reflect ONLY the calling window's bound profile!
    let effective_profile = if let Some(ref route) = window_route {
        cfg.profiles.iter().find(|p| p.id == route.profile_id)
    } else {
        cfg.active_profile_id
            .as_deref()
            .and_then(|id| cfg.profiles.iter().find(|p| p.id == id))
    };

    let native_watcher_notifications = if let Some(ref route) = window_route {
        state
            .registry
            .get_meta(&route.profile_id)
            .is_some_and(|m| m.has_active_watcher)
    } else {
        has_joined
    };

    let oob_state = state.oob_state.lock().unwrap().clone();

    Ok(DesktopInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        bridge_base_url: state.bridge.bridge_base_url(),
        bridge_url: window_route
            .as_ref()
            .map(|r| r.origin_url())
            .unwrap_or_else(|| state.bridge.bridge_base_url()),
        bridge_port: state.bridge_port,
        active_profile_id: effective_profile.map(|p| p.id.clone()),
        active_profile_name: effective_profile.map(|p| p.name.clone()),
        active_hub_url: effective_profile.map(|p| p.url.clone()),
        active_profile_kind: effective_profile.map(|p| p.kind.clone()),
        active_profile_uses_ssh_tunnel: effective_profile.is_some_and(|p| p.use_ssh_tunnel),
        active_profile_is_local: effective_profile.is_some_and(is_profile_local_hub),
        window_profile_id: window_route.as_ref().map(|r| r.profile_id.clone()),
        window_runtime_id: window_route.as_ref().and_then(|r| r.runtime_id.clone()),
        window_mode,
        workspace_mode: has_joined,
        badge_managed_by_desktop: has_joined,
        native_watcher_notifications,
        desktop_notifications_enabled: cfg.desktop_notifications_enabled,
        close_to_tray: cfg.close_to_tray,
        preferred_editor: cfg.preferred_editor.clone(),
        quick_bar_shortcut: cfg.quick_bar_shortcut.clone(),
        oob_state,
    })
}

#[tauri::command]
pub async fn desktop_list_profiles(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<Vec<HubProfileView>, String> {
    let caller = resolve_caller_origin(&window, &state);
    let cfg = state.config.lock().unwrap().clone();
    let config_dir = state.config_dir.clone();
    let registry = state.registry.clone();
    let bridge = state.bridge.clone();
    tauri::async_runtime::spawn_blocking(move || match caller {
        Ok(CallerOrigin::Bundled) => cfg
            .profiles
            .iter()
            .map(|p| build_profile_view_from(&config_dir, &registry, &bridge, &cfg, p))
            .collect(),
        Ok(CallerOrigin::Bridge(route)) => cfg
            .profiles
            .iter()
            .find(|p| p.id == route.profile_id)
            .map(|p| vec![build_profile_view_from(&config_dir, &registry, &bridge, &cfg, p)])
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    })
    .await
    .map_err(|e| format!("读取设备配置列表任务异常: {e}"))
}

#[tauri::command]
pub async fn desktop_save_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: SaveProfileInput,
) -> Result<Vec<HubProfileView>, String> {
    require_bundled_origin(&window)?;
    let activate = input.activate.unwrap_or(false);
    let (saved, target_changed, prev_joined) = {
        let mut cfg = state.config.lock().unwrap();
        let prev = input
            .id
            .as_deref()
            .and_then(|id| cfg.profiles.iter().find(|p| p.id == id))
            .cloned();

        let patch = ProfileMetadataPatch {
            kind: input.kind,
            wsl_distro: input.wsl_distro.map(|d| {
                let t = d.trim().to_string();
                if t.is_empty() { None } else { Some(t) }
            }),
            ssh_target: input.ssh_target.map(|s| {
                let t = s.trim().to_string();
                if t.is_empty() { None } else { Some(t) }
            }),
            ssh_remote_port: input.ssh_remote_port.map(Some),
            use_ssh_tunnel: input.use_ssh_tunnel,
            include_in_workspace: input.include_in_workspace,
            ..Default::default()
        };

        let profile = upsert_profile_with_meta(
            &mut cfg,
            input.id,
            input.name,
            input.url,
            activate,
            patch,
        )?;
        let changed = prev.as_ref().is_some_and(|old| {
            !same_url_origin(&old.url, &profile.url)
                || old.ssh_target != profile.ssh_target
                || old.ssh_remote_port != profile.ssh_remote_port
                || old.wsl_distro != profile.wsl_distro
                || old.use_ssh_tunnel != profile.use_ssh_tunnel
        });
        save_config(&state.config_dir, &cfg)?;
        (profile, changed, prev.is_some_and(|p| p.include_in_workspace))
    };

    if input.clear_password == Some(true) {
        delete_hub_password(&state.config_dir, &saved.id)?;
    } else if let Some(password) = input.password.filter(|p| !p.trim().is_empty()) {
        store_hub_password(&state.config_dir, &saved.id, &password)?;
    } else if target_changed {
        // M3 §3: Never carry a stored password over to a different target host/port/distro.
        delete_hub_password(&state.config_dir, &saved.id)?;
    }

    if target_changed {
        let next_gen = state.registry.current_generation(&saved.id).saturating_add(1);
        state.bridge.revoke_profile(&saved.id, next_gen);
        state.ssh_tunnel.stop_profile(&saved.id);
    }

    if saved.include_in_workspace {
        spawn_profile_watcher(app.clone(), saved.id.clone());
    } else if prev_joined {
        let next_gen = state.registry.stop_profile_watcher(&saved.id, true);
        state.bridge.revoke_profile(&saved.id, next_gen);
        state.ssh_tunnel.stop_profile(&saved.id);
    } else {
        // If credentials updated for an existing watcher, poke it.
        let _ = state.registry.trigger_refresh(&saved.id);
    }

    if state.oob_state.lock().unwrap().state == "error" {
        emit_oob_state(&app, "ready", None);
    }
    let cfg_clone = state.config.lock().unwrap().clone();
    refresh_tray_menu(&app, &cfg_clone);
    emit_workspace_changed_and_badge(&app);
    Ok(build_profile_views(&state))
}

#[tauri::command]
pub async fn desktop_delete_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    id: String,
) -> Result<Vec<HubProfileView>, String> {
    require_bundled_origin(&window)?;
    let cfg_clone = {
        let mut cfg = state.config.lock().unwrap();
        delete_profile(&mut cfg, &id)?;
        save_config(&state.config_dir, &cfg)?;
        cfg.clone()
    };
    let next_gen = state.registry.remove_profile(&id);
    state.bridge.revoke_profile(&id, next_gen);
    state.ssh_tunnel.stop_profile(&id);
    let _ = delete_hub_password(&state.config_dir, &id);
    refresh_tray_menu(&app, &cfg_clone);
    emit_workspace_changed_and_badge(&app);
    Ok(build_profile_views(&state))
}

// ---------- M1–M4 Multi-Device Workspace Commands ----------

#[tauri::command]
pub async fn desktop_workspace_snapshot(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<WorkspaceSnapshot, String> {
    require_bundled_origin(&window)?;
    let cfg = state.config.lock().unwrap().clone();
    let config_dir = state.config_dir.clone();
    let registry = state.registry.clone();
    let bridge = state.bridge.clone();
    tauri::async_runtime::spawn_blocking(move || {
        build_workspace_snapshot_from(&config_dir, &registry, &bridge, cfg)
    })
    .await
    .map_err(|e| format!("读取工作空间快照任务异常: {e}"))
}

#[tauri::command]
pub async fn desktop_refresh_workspace(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    profile_id: Option<String>,
) -> Result<WorkspaceSnapshot, String> {
    require_bundled_origin(&window)?;
    if let Some(pid) = profile_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let is_joined = {
            let cfg = state.config.lock().unwrap();
            cfg.profiles
                .iter()
                .find(|p| p.id == pid)
                .is_some_and(|p| p.include_in_workspace)
        };
        if is_joined && !state.registry.trigger_refresh(pid) {
            spawn_profile_watcher(app.clone(), pid.to_string());
        }
    } else {
        let joined_ids: Vec<String> = {
            let cfg = state.config.lock().unwrap();
            cfg.profiles
                .iter()
                .filter(|p| p.include_in_workspace)
                .map(|p| p.id.clone())
                .collect()
        };
        for pid in joined_ids {
            if !state.registry.trigger_refresh(&pid) {
                spawn_profile_watcher(app.clone(), pid);
            }
        }
    }
    emit_workspace_changed_and_badge(&app);
    Ok(build_workspace_snapshot(&state))
}

#[tauri::command]
pub async fn desktop_join_workspace(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    profile_id: String,
) -> Result<JoinWorkspaceResponse, String> {
    require_bundled_origin(&window)?;
    let profile = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.id == profile_id)
            .cloned()
            .ok_or_else(|| "未找到目标 Hub 配置".to_string())?
    };

    let bearer = load_hub_password(&state.config_dir, &profile.id);
    let (_effective_url, http_probe, cli_probe) =
        probe_profile_cli_and_http(&state, &profile, bearer.as_deref(), None).await?;

    if !http_probe.reachable {
        return Err(http_probe
            .error
            .unwrap_or_else(|| "无法连接到目标设备，请确认服务已启动".to_string()));
    }
    if http_probe.auth_required && !http_probe.authenticated {
        return Err(http_probe
            .error
            .unwrap_or_else(|| "目标设备需要访问密码，请先填写并保存密码".to_string()));
    }

    let cfg_snap = state.config.lock().unwrap().clone();
    let verified_rt = match evaluate_identity_and_capability(
        &cfg_snap,
        &profile,
        &http_probe,
        cli_probe.as_ref(),
        false,
    ) {
        IdentityCheckOutcome::Verified(rt) => rt,
        IdentityCheckOutcome::UpgradeRequired(msg) => {
            let cur_gen = state.registry.current_generation(&profile.id);
            state.bridge.revoke_profile(&profile.id, cur_gen.saturating_add(1));
            state.registry.mark_status(
                &profile.id,
                cur_gen,
                ConnectionStatus::Offline,
                Some(msg.clone()),
                http_probe.hub_version.clone(),
                Some(http_probe.capabilities.clone()),
                None,
            );
            emit_workspace_changed_and_badge(&app);
            return Err(msg);
        }
        IdentityCheckOutcome::DuplicateRuntime {
            existing_profile_id,
            existing_profile_name,
            ..
        } => {
            return Err(format!(
                "该设备已绑定至已有配置「{existing_profile_name}」({existing_profile_id})，不允许重复加入工作空间，请使用已有连接"
            ));
        }
        IdentityCheckOutcome::IdentityMismatch {
            observed_runtime_id,
            message,
        } => {
            let gen = state.registry.current_generation(&profile.id);
            state.bridge.revoke_profile(&profile.id, gen.saturating_add(1));
            state
                .registry
                .mark_identity_mismatch(&profile.id, gen, observed_runtime_id, message.clone());
            emit_workspace_changed_and_badge(&app);
            return Err(message);
        }
    };

    let cfg_clone = {
        let mut cfg = state.config.lock().unwrap();
        let item = cfg
            .profiles
            .iter_mut()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| "目标配置已被移除".to_string())?;
        item.runtime_id = Some(verified_rt);
        item.include_in_workspace = true;
        save_config(&state.config_dir, &cfg)?;
        cfg.clone()
    };

    spawn_profile_watcher(app.clone(), profile_id.clone());
    refresh_tray_menu(&app, &cfg_clone);
    emit_workspace_changed_and_badge(&app);

    let profiles = build_profile_views(&state);
    let view = profiles
        .iter()
        .find(|p| p.id == profile_id)
        .cloned()
        .ok_or_else(|| "读取设备配置失败".to_string())?;
    Ok(JoinWorkspaceResponse {
        profile: view,
        profiles,
        snapshot: build_workspace_snapshot(&state),
    })
}

#[tauri::command]
pub async fn desktop_leave_workspace(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    profile_id: String,
) -> Result<LeaveWorkspaceResponse, String> {
    require_bundled_origin(&window)?;
    let cfg_clone = {
        let mut cfg = state.config.lock().unwrap();
        let item = cfg
            .profiles
            .iter_mut()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| "未找到目标 Hub 配置".to_string())?;
        item.include_in_workspace = false;
        save_config(&state.config_dir, &cfg)?;
        cfg.clone()
    };

    let next_gen = state.registry.stop_profile_watcher(&profile_id, true);
    state.bridge.revoke_profile(&profile_id, next_gen);
    state.ssh_tunnel.stop_profile(&profile_id);
    refresh_tray_menu(&app, &cfg_clone);
    emit_workspace_changed_and_badge(&app);

    Ok(LeaveWorkspaceResponse {
        profiles: build_profile_views(&state),
        snapshot: build_workspace_snapshot(&state),
    })
}

#[tauri::command]
pub async fn desktop_rebind_runtime(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    profile_id: String,
) -> Result<JoinWorkspaceResponse, String> {
    require_bundled_origin(&window)?;
    let profile = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.id == profile_id)
            .cloned()
            .ok_or_else(|| "未找到目标 Hub 配置".to_string())?
    };

    let bearer = load_hub_password(&state.config_dir, &profile.id);
    let (_effective_url, http_probe, cli_probe) =
        probe_profile_cli_and_http(&state, &profile, bearer.as_deref(), None).await?;
    if !http_probe.reachable {
        return Err(http_probe
            .error
            .unwrap_or_else(|| "目标设备不可达，无法重新绑定身份".to_string()));
    }
    if http_probe.auth_required && !http_probe.authenticated {
        return Err(http_probe
            .error
            .unwrap_or_else(|| "访问密码无效，请先更新密码后再重新绑定".to_string()));
    }

    let cfg_snap = state.config.lock().unwrap().clone();
    let new_rt = match evaluate_identity_and_capability(
        &cfg_snap,
        &profile,
        &http_probe,
        cli_probe.as_ref(),
        true,
    ) {
        IdentityCheckOutcome::Verified(rt) => rt,
        IdentityCheckOutcome::UpgradeRequired(msg) => return Err(msg),
        IdentityCheckOutcome::DuplicateRuntime {
            existing_profile_name,
            ..
        } => {
            return Err(format!(
                "目标运行时已绑定至已有配置「{existing_profile_name}」，无法重复绑定"
            ));
        }
        IdentityCheckOutcome::IdentityMismatch { message, .. } => return Err(message),
    };

    // Revoke previous bridge route & generation before binding the new runtimeId!
    let next_gen = state.registry.stop_profile_watcher(&profile_id, false);
    state.bridge.revoke_profile(&profile_id, next_gen);

    let (rejoined, cfg_clone) = {
        let mut cfg = state.config.lock().unwrap();
        let item = cfg
            .profiles
            .iter_mut()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| "目标配置已被移除".to_string())?;
        item.runtime_id = Some(new_rt);
        let inc = item.include_in_workspace;
        save_config(&state.config_dir, &cfg)?;
        (inc, cfg.clone())
    };

    if rejoined {
        spawn_profile_watcher(app.clone(), profile_id.clone());
    }
    refresh_tray_menu(&app, &cfg_clone);
    emit_workspace_changed_and_badge(&app);

    let profiles = build_profile_views(&state);
    let view = profiles
        .iter()
        .find(|p| p.id == profile_id)
        .cloned()
        .ok_or_else(|| "读取重新绑定后的配置失败".to_string())?;
    Ok(JoinWorkspaceResponse {
        profile: view,
        profiles,
        snapshot: build_workspace_snapshot(&state),
    })
}

#[tauri::command]
pub async fn desktop_set_wsl_keepalive(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    profile_id: String,
    enabled: bool,
) -> Result<SetWslKeepaliveResponse, String> {
    require_bundled_origin(&window)?;
    let distro = {
        let cfg = state.config.lock().unwrap();
        let profile = cfg
            .profiles
            .iter()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| "未找到目标 WSL 配置".to_string())?;
        if profile.kind != HubProfileKind::LocalWsl {
            return Err("仅 WSL2 设备配置支持「登录后保持此 WSL 在线」".to_string());
        }
        profile
            .wsl_distro
            .clone()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "该 WSL2 配置缺少发行版名称".to_string())?
    };

    let distro_clone = distro.clone();
    let keepalive_status = tauri::async_runtime::spawn_blocking(move || {
        set_wsl_keepalive(&distro_clone, enabled)
    })
    .await
    .map_err(|e| format!("配置 WSL 登录保活任务异常: {e}"))??;

    {
        let mut cfg = state.config.lock().unwrap();
        if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == profile_id) {
            p.wsl_keepalive_enabled = enabled;
            save_config(&state.config_dir, &cfg)?;
        }
    }
    state
        .registry
        .update_keepalive_status(&profile_id, keepalive_status.clone());
    emit_workspace_changed_and_badge(&app);

    let profiles = build_profile_views(&state);
    let profile = profiles
        .into_iter()
        .find(|p| p.id == profile_id)
        .ok_or_else(|| "读取更新后的 WSL 配置失败".to_string())?;
    Ok(SetWslKeepaliveResponse {
        profile,
        keepalive_status,
    })
}

/// Offline-safe WSL connect + wake: never fetches GitHub releases or remote installers.
#[tauri::command]
pub async fn desktop_connect_wsl_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: ConnectWslProfileInput,
) -> Result<JoinWorkspaceResponse, String> {
    require_bundled_origin(&window)?;
    let distro = validate_wsl_distro_name(&input.distro)?;
    let port = input.port.unwrap_or(4318);
    let url = format!("http://127.0.0.1:{port}");

    let (http_probe, cli_probe, wake_err) = wake_wsl_and_probe(&distro, &url, None, true).await;
    if !http_probe.reachable {
        return Err(wake_err
            .or(http_probe.error)
            .unwrap_or_else(|| format!("WSL2「{distro}」端口 {port} 不可达，请确认已安装并启动 Mangosteen 服务")));
    }

    let display_name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("本机 WSL ({distro})"));

    let existing_id = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| matches_wsl_profile(p, &distro, port))
            .map(|p| p.id.clone())
    };

    let want_join = input.join_workspace.unwrap_or(true);
    let saved_id = {
        let mut cfg = state.config.lock().unwrap();
        let created = upsert_profile_with_meta(
            &mut cfg,
            existing_id,
            display_name,
            url,
            false,
            ProfileMetadataPatch {
                kind: Some(HubProfileKind::LocalWsl),
                wsl_distro: Some(Some(distro)),
                ssh_target: Some(None),
                ssh_remote_port: Some(None),
                use_ssh_tunnel: Some(false),
                ..Default::default()
            },
        )?;
        save_config(&state.config_dir, &cfg)?;
        created.id
    };

    if want_join {
        let cfg_snap = state.config.lock().unwrap().clone();
        let prof = cfg_snap
            .profiles
            .iter()
            .find(|p| p.id == saved_id)
            .cloned()
            .ok_or_else(|| "读取 WSL 配置失败".to_string())?;
        match evaluate_identity_and_capability(
            &cfg_snap,
            &prof,
            &http_probe,
            cli_probe.as_ref(),
            false,
        ) {
            IdentityCheckOutcome::Verified(rt) => {
                {
                    let mut cfg = state.config.lock().unwrap();
                    if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == saved_id) {
                        p.runtime_id = Some(rt);
                        p.include_in_workspace = true;
                        save_config(&state.config_dir, &cfg)?;
                    }
                }
                spawn_profile_watcher(app.clone(), saved_id.clone());
            }
            IdentityCheckOutcome::UpgradeRequired(msg) => return Err(msg),
            IdentityCheckOutcome::DuplicateRuntime {
                existing_profile_name,
                ..
            } => {
                return Err(format!(
                    "该 WSL 运行时已绑定至已有配置「{existing_profile_name}」，请直接使用已有连接"
                ));
            }
            IdentityCheckOutcome::IdentityMismatch { message, .. } => return Err(message),
        }
    }

    let cfg_clone = state.config.lock().unwrap().clone();
    refresh_tray_menu(&app, &cfg_clone);
    emit_workspace_changed_and_badge(&app);

    let profiles = build_profile_views(&state);
    let profile = profiles
        .iter()
        .find(|p| p.id == saved_id)
        .cloned()
        .ok_or_else(|| "读取 WSL 配置失败".to_string())?;
    Ok(JoinWorkspaceResponse {
        profile,
        profiles,
        snapshot: build_workspace_snapshot(&state),
    })
}

// ---------- Profile Switch, Test, Navigation & Deeplinks ----------

#[tauri::command]
pub async fn desktop_switch_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    id: String,
    navigate: Option<bool>,
    mode: Option<String>,
) -> Result<DesktopInfo, String> {
    let caller = resolve_caller_origin(&window, &state)?;
    let (validated_pid, _) = validate_detail_window_target(&caller, Some(&id), None)?;
    let target_id = validated_pid.ok_or_else(|| "未指定目标 Hub 配置".to_string())?;
    let route_mode = parse_route_mode(mode.as_deref());

    {
        let cfg = state.config.lock().unwrap();
        if !cfg.profiles.iter().any(|p| p.id == target_id) {
            return Err("未找到目标 Hub 配置".to_string());
        }
    }

    if navigate.unwrap_or(true) {
        open_profile_in_main(&app, &state, &target_id, route_mode, None, None).await?;
    } else {
        let mut cfg = state.config.lock().unwrap();
        cfg.active_profile_id = Some(target_id);
        save_config(&state.config_dir, &cfg)?;
        refresh_tray_menu(&app, &cfg);
    }

    desktop_get_info(window, state).await
}

#[tauri::command]
pub async fn desktop_test_hub(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    url: String,
    profile_id: Option<String>,
    password: Option<String>,
) -> Result<HubProbeResult, String> {
    require_bundled_origin(&window)?;
    let existing_profile = profile_id.as_deref().and_then(|pid| {
        let cfg = state.config.lock().unwrap();
        cfg.profiles.iter().find(|p| p.id == pid).cloned()
    });

    // Use a dedicated ephemeral probe slot when testing an unjoined/inactive SSH profile
    // so active SSH tunnels on other profiles are NEVER disturbed or torn down!
    let mut ephemeral_slot_to_clean: Option<String> = None;
    let (base_url, wsl_distro, ssh_target_for_cli) =
        if let Some(ref prof) = existing_profile {
            if prof.kind == HubProfileKind::RemoteSsh && prof.use_ssh_tunnel {
                let slot = if prof.include_in_workspace {
                    None
                } else {
                    let s = format!("probe:{}", prof.id);
                    ephemeral_slot_to_clean = Some(s.clone());
                    Some(s)
                };
                match resolve_effective_profile_url(&state, prof, slot.as_deref()).await {
                    Ok(u) => (u, None, prof.ssh_target.clone()),
                    Err(err) => {
                        return Ok(HubProbeResult {
                            reachable: false,
                            authenticated: false,
                            auth_required: false,
                            hub_version: None,
                            runtime_id: None,
                            capabilities: Vec::new(),
                            supports_scope_local: false,
                            cli_runtime_id: None,
                            identity_mismatch: false,
                            duplicate_profile_id: None,
                            duplicate_profile_name: None,
                            error: Some(err),
                        });
                    }
                }
            } else {
                match normalize_hub_url(&url) {
                    Ok(u) => (u, prof.wsl_distro.clone(), None),
                    Err(err) => {
                        return Ok(HubProbeResult {
                            reachable: false,
                            authenticated: false,
                            auth_required: false,
                            hub_version: None,
                            runtime_id: None,
                            capabilities: Vec::new(),
                            supports_scope_local: false,
                            cli_runtime_id: None,
                            identity_mismatch: false,
                            duplicate_profile_id: None,
                            duplicate_profile_name: None,
                            error: Some(err),
                        });
                    }
                }
            }
        } else {
            match normalize_hub_url(&url) {
                Ok(u) => (u, None, None),
                Err(err) => {
                    return Ok(HubProbeResult {
                        reachable: false,
                        authenticated: false,
                        auth_required: false,
                        hub_version: None,
                        runtime_id: None,
                        capabilities: Vec::new(),
                        supports_scope_local: false,
                        cli_runtime_id: None,
                        identity_mismatch: false,
                        duplicate_profile_id: None,
                        duplicate_profile_name: None,
                        error: Some(err),
                    });
                }
            }
        };

    let explicit_bearer = password
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    // Only reuse stored Keychain credentials when testing the SAME Hub origin (or same SSH tunnel profile).
    let bearer = explicit_bearer.or_else(|| {
        let pid = profile_id.as_deref()?;
        let prof = existing_profile.as_ref()?;
        if (prof.kind == HubProfileKind::RemoteSsh && prof.use_ssh_tunnel)
            || same_url_origin(&prof.url, &base_url)
        {
            load_hub_password(&state.config_dir, pid)
        } else {
            None
        }
    });

    let (http_probe, cli_probe) = if let Some(ref distro) = wsl_distro {
        let (hp, cp, wake_err) = wake_wsl_and_probe(distro, &base_url, bearer.as_deref(), true).await;
        let mut hp = hp;
        if !hp.reachable && wake_err.is_some() {
            hp.error = wake_err;
        }
        (hp, cp)
    } else {
        let hp = probe_hub_http(&base_url, bearer.as_deref()).await;
        let cp = if hp.reachable {
            if let Some(target) = ssh_target_for_cli {
                tauri::async_runtime::spawn_blocking(move || probe_ssh_cli_status(&target))
                    .await
                    .ok()
                    .and_then(Result::ok)
            } else {
                None
            }
        } else {
            None
        };
        (hp, cp)
    };

    if let Some(slot) = ephemeral_slot_to_clean {
        state.ssh_tunnel.stop_profile(&slot);
    }

    let cli_runtime_id = cli_probe.as_ref().and_then(|c| c.runtime_id.clone());
    let supports_scope_local = http_probe.supports_scope_local();
    let mut identity_mismatch = false;
    let mut duplicate_profile_id = None;
    let mut duplicate_profile_name = None;
    let mut final_error = http_probe.error.clone();

    if http_probe.reachable && http_probe.authenticated {
        let expected_port = existing_profile
            .as_ref()
            .filter(|p| p.kind == HubProfileKind::RemoteSsh && p.use_ssh_tunnel)
            .and_then(|p| p.ssh_remote_port)
            .unwrap_or_else(|| profile_url_port(&base_url));
        if let Err(err) = cross_check_runtime_identity(
            cli_probe.as_ref(),
            expected_port,
            http_probe.runtime_id.as_deref(),
        ) {
            identity_mismatch = true;
            final_error = Some(err);
        } else if let Some(ref rt) = http_probe.runtime_id {
            let cfg = state.config.lock().unwrap();
            if let Some(dup) = find_profile_by_runtime_id(&cfg, rt, profile_id.as_deref()) {
                duplicate_profile_id = Some(dup.id.clone());
                duplicate_profile_name = Some(dup.name.clone());
            }
            if let Some(ref prof) = existing_profile {
                if let Some(ref bound) = prof.runtime_id {
                    if !bound.eq_ignore_ascii_case(rt) {
                        identity_mismatch = true;
                        final_error = Some(format!(
                            "设备身份冲突：已绑定 {bound}，探测返回 {rt}"
                        ));
                    }
                }
            }
        }
    }

    Ok(HubProbeResult {
        reachable: http_probe.reachable,
        authenticated: http_probe.authenticated,
        auth_required: http_probe.auth_required,
        hub_version: http_probe.hub_version,
        runtime_id: http_probe.runtime_id,
        capabilities: http_probe.capabilities,
        supports_scope_local,
        cli_runtime_id,
        identity_mismatch,
        duplicate_profile_id,
        duplicate_profile_name,
        error: final_error,
    })
}

/// Ensures the target profile's bridge route is live without navigating the main window away from `launcher_url()`.
#[tauri::command]
pub async fn desktop_ensure_profile_bridge(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    profile_id: String,
    mode: Option<String>,
) -> Result<EnsureProfileBridgeResponse, String> {
    require_bundled_origin(&window)?;
    let clean_id = profile_id.trim();
    if clean_id.is_empty() {
        return Err("缺少目标设备配置 ID (profileId)".to_string());
    }
    let route_mode = parse_route_mode(mode.as_deref());
    ensure_profile_bridge_route_inner(&state, clean_id, route_mode, Some(&app)).await
}

/// One-shot consumption of any pending navigation queued before the bundled React app mounted.
#[tauri::command]
pub fn desktop_take_pending_navigation(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<Option<NavigatePayload>, String> {
    require_bundled_origin(&window)?;
    Ok(take_pending_navigation_from(
        &state.pending_navigation,
        &state.main_ui_mounted,
        window.label() == "main",
    ))
}

/// Navigates the main window in-place to the built-in Workspace Inbox view (`view: "inbox"`).
#[tauri::command]
pub fn desktop_open_overview(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<(), String> {
    let _ = resolve_caller_origin(&window, &state)?;
    hide_quickbar(&app);
    hide_tray_popover(&app);
    show_main_window(&app);
    dispatch_main_navigation(&app, &state, NavigatePayload::inbox(), launcher_url())
}

/// Navigates the main window in-place to built-in connection management (`view: "settings"`, `settingsSection: "connections"`).
#[tauri::command]
pub fn desktop_open_launcher(app: AppHandle, state: State<'_, DesktopAppState>) {
    hide_quickbar(&app);
    hide_tray_popover(&app);
    show_main_window(&app);
    let _ = dispatch_main_navigation(
        &app,
        &state,
        NavigatePayload::settings_connections(),
        launcher_manage_url(),
    );
}

#[tauri::command]
pub fn desktop_take_overview_notice(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<Option<DeeplinkNotice>, String> {
    require_bundled_origin(&window)?;
    Ok(state.pending_overview_notice.lock().unwrap().take())
}

#[tauri::command]
pub async fn desktop_open_workspace(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    route: Option<String>,
    profile_id: Option<String>,
    runtime_id: Option<String>,
    mode: Option<String>,
) -> Result<(), String> {
    let caller = resolve_caller_origin(&window, &state)?;
    let (target_pid, target_rt) = validate_detail_window_target(
        &caller,
        profile_id.as_deref(),
        runtime_id.as_deref(),
    )?;

    let resolved_pid = if let Some(pid) = target_pid {
        pid
    } else if let Some(rt) = target_rt {
        let cfg = state.config.lock().unwrap();
        find_profile_by_runtime_id(&cfg, &rt, None)
            .map(|p| p.id.clone())
            .ok_or_else(|| format!("未找到已绑定运行时 {rt} 的设备配置"))?
    } else {
        // Never silently route to "last active" when target is unspecified — open Workspace Overview!
        return desktop_open_overview(app, window, state);
    };

    let route_mode = parse_route_mode(mode.as_deref());
    let (project, task) = parse_project_and_task_from_route(route.as_deref());
    open_profile_in_main(&app, &state, &resolved_pid, route_mode, project, task).await?;
    Ok(())
}

#[tauri::command]
pub async fn desktop_focus_task(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    profile_id: Option<String>,
    runtime_id: Option<String>,
    project_id: Option<String>,
    task_id: Option<String>,
) -> Result<(), String> {
    let caller = resolve_caller_origin(&window, &state)?;
    let (validated_pid, validated_rt) = validate_detail_window_target(
        &caller,
        profile_id.as_deref(),
        runtime_id.as_deref(),
    )?;

    let target_profile = {
        let cfg = state.config.lock().unwrap();
        match (validated_pid, validated_rt) {
            (Some(pid), Some(rt)) => {
                let prof = cfg
                    .profiles
                    .iter()
                    .find(|p| p.id == pid)
                    .cloned()
                    .ok_or_else(|| "未找到目标设备配置".to_string())?;
                if let Some(ref bound) = prof.runtime_id {
                    if !bound.eq_ignore_ascii_case(&rt) {
                        return Err("目标设备的 profileId 与 runtimeId 不一致".to_string());
                    }
                }
                prof
            }
            (Some(pid), None) => cfg
                .profiles
                .iter()
                .find(|p| p.id == pid)
                .cloned()
                .ok_or_else(|| "未找到目标设备配置".to_string())?,
            (None, Some(rt)) => find_profile_by_runtime_id(&cfg, &rt, None)
                .cloned()
                .ok_or_else(|| format!("未找到已绑定运行时 {rt} 的设备配置"))?,
            (None, None) => {
                return Err("请明确指定目标设备（profileId 或 runtimeId）".to_string());
            }
        }
    };

    if state
        .registry
        .get_meta(&target_profile.id)
        .is_some_and(|m| m.status == ConnectionStatus::IdentityMismatch)
    {
        return Err("目标设备存在身份校验冲突，已阻断跳转".to_string());
    }

    let clean_proj = project_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let clean_task = task_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    open_profile_in_main(
        &app,
        &state,
        &target_profile.id,
        BridgeRouteMode::Local,
        clean_proj,
        clean_task,
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub fn desktop_set_badge_count(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    count: u32,
) {
    let cfg = state.config.lock().unwrap().clone();
    let has_joined = cfg.profiles.iter().any(|p| p.include_in_workspace);
    let caller_is_bundled = window
        .url()
        .ok()
        .is_some_and(|u| is_bundled_tauri_url(&u));

    if has_joined {
        // M4 §4: Never let a single detail page clobber the aggregated deduplicated badge count!
        if should_ignore_detail_badge_override(caller_is_bundled, has_joined) {
            return;
        }
        let sources = state
            .registry
            .build_joined_source_snapshots(&cfg, &state.bridge);
        let dedup = compute_deduplicated_badge_count(&sources);
        update_tray_badge(&app, dedup);
        return;
    }

    update_tray_badge(&app, count);
}

#[tauri::command]
pub fn desktop_send_notification(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    title: String,
    body: Option<String>,
) {
    // M4 §4: Suppress duplicate notifications from detail pages whose profile already has a native watcher.
    if let Ok(CallerOrigin::Bridge(route)) = resolve_caller_origin(&window, &state) {
        if state
            .registry
            .get_meta(&route.profile_id)
            .is_some_and(|m| m.has_active_watcher)
        {
            return;
        }
    }
    let mut builder = app.notification().builder().title(title);
    if let Some(text) = body.filter(|b| !b.trim().is_empty()) {
        builder = builder.body(text);
    }
    let _ = builder.show();
}

#[tauri::command]
pub fn desktop_set_notifications_enabled(
    state: State<'_, DesktopAppState>,
    enabled: bool,
) -> Result<bool, String> {
    let mut cfg = state.config.lock().unwrap();
    if cfg.desktop_notifications_enabled != enabled {
        cfg.desktop_notifications_enabled = enabled;
        save_config(&state.config_dir, &cfg)?;
    }
    Ok(cfg.desktop_notifications_enabled)
}

#[tauri::command]
pub fn desktop_set_close_to_tray(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    enabled: bool,
) -> Result<bool, String> {
    require_bundled_origin(&window)?;
    let mut cfg = state.config.lock().unwrap();
    cfg.close_to_tray = enabled;
    save_config(&state.config_dir, &cfg)?;
    Ok(cfg.close_to_tray)
}

#[tauri::command]
pub fn desktop_take_pending_deeplink(state: State<'_, DesktopAppState>) -> Option<DeepLinkTarget> {
    state.pending_deeplink.lock().unwrap().take()
}

#[tauri::command]
pub fn desktop_open_external_url(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    url: String,
) -> Result<(), String> {
    let _ = resolve_caller_origin(&window, &state)?;
    let parsed = Url::parse(url.trim()).map_err(|_| "无效的链接地址".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("仅支持打开 http/https 外部链接".to_string());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| format!("打开外部链接失败: {e}"))
}

// ---------- Local Editors, Terminal & WSL Mapping ----------

#[tauri::command]
pub async fn desktop_list_editors(
    state: State<'_, DesktopAppState>,
) -> Result<EditorEnvironmentInfo, String> {
    let (preferred_editor, node_wsl_map) = {
        let cfg = state.config.lock().unwrap();
        (cfg.preferred_editor.clone(), cfg.node_wsl_map.clone())
    };
    tauri::async_runtime::spawn_blocking(move || EditorEnvironmentInfo {
        editors: detect_installed_editors(),
        preferred_editor,
        wsl_distros: detect_wsl_distros(),
        node_wsl_map,
    })
    .await
    .map_err(|e| format!("检测本机编辑器环境任务异常: {e}"))
}

#[tauri::command]
pub fn desktop_set_preferred_editor(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    editor_id: Option<String>,
) -> Result<Option<String>, String> {
    let _ = resolve_caller_origin(&window, &state)?;
    let mut cfg = state.config.lock().unwrap();
    cfg.preferred_editor = editor_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    save_config(&state.config_dir, &cfg)?;
    Ok(cfg.preferred_editor.clone())
}

#[tauri::command]
pub fn desktop_set_node_wsl_distro(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    node_id: String,
    distro: Option<String>,
) -> Result<(), String> {
    let _ = resolve_caller_origin(&window, &state)?;
    let nid = node_id.trim().to_string();
    if nid.is_empty() {
        return Err("节点 ID 不能为空".to_string());
    }
    let mut cfg = state.config.lock().unwrap();
    match distro
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        Some(d) => {
            cfg.node_wsl_map.insert(nid, d);
        }
        None => {
            cfg.node_wsl_map.remove(&nid);
        }
    }
    save_config(&state.config_dir, &cfg)
}

fn infer_window_wsl_distro(
    caller: &CallerOrigin,
    cfg: &DesktopConfig,
    explicit: Option<&str>,
    node_id: Option<&str>,
) -> Option<String> {
    if let Some(d) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(d.to_string());
    }
    if node_id.is_none() || node_id == Some("local") {
        if let CallerOrigin::Bridge(route) = caller {
            if let Some(prof) = cfg.profiles.iter().find(|p| p.id == route.profile_id) {
                if prof.kind == HubProfileKind::LocalWsl {
                    return prof.wsl_distro.clone();
                }
            }
        }
    }
    None
}

#[tauri::command]
pub async fn desktop_open_in_editor(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    mut req: OpenInEditorRequest,
) -> Result<String, String> {
    let caller = resolve_caller_origin(&window, &state)?;
    let (preferred, wsl_map) = {
        let cfg = state.config.lock().unwrap();
        if req.wsl_distro.is_none() {
            req.wsl_distro = infer_window_wsl_distro(
                &caller,
                &cfg,
                req.wsl_distro.as_deref(),
                req.node_id.as_deref(),
            );
        }
        (cfg.preferred_editor.clone(), cfg.node_wsl_map.clone())
    };
    tauri::async_runtime::spawn_blocking(move || {
        launch_in_editor(&req, preferred.as_deref(), &wsl_map)
    })
    .await
    .map_err(|e| format!("打开编辑器任务异常: {e}"))?
}

#[tauri::command]
pub async fn desktop_open_in_terminal(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    path: String,
    node_id: Option<String>,
    wsl_distro: Option<String>,
) -> Result<(), String> {
    let caller = resolve_caller_origin(&window, &state)?;
    let (wsl_map, eff_distro) = {
        let cfg = state.config.lock().unwrap();
        let d = infer_window_wsl_distro(&caller, &cfg, wsl_distro.as_deref(), node_id.as_deref());
        (cfg.node_wsl_map.clone(), d)
    };
    tauri::async_runtime::spawn_blocking(move || {
        launch_in_terminal(&path, node_id.as_deref(), eff_distro.as_deref(), &wsl_map)
    })
    .await
    .map_err(|e| format!("打开终端任务异常: {e}"))?
}

#[tauri::command]
pub async fn desktop_reveal_in_file_manager(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    path: String,
    node_id: Option<String>,
    wsl_distro: Option<String>,
) -> Result<(), String> {
    let caller = resolve_caller_origin(&window, &state)?;
    let (wsl_map, eff_distro) = {
        let cfg = state.config.lock().unwrap();
        let d = infer_window_wsl_distro(&caller, &cfg, wsl_distro.as_deref(), node_id.as_deref());
        (cfg.node_wsl_map.clone(), d)
    };
    tauri::async_runtime::spawn_blocking(move || {
        launch_in_file_manager(&path, node_id.as_deref(), eff_distro.as_deref(), &wsl_map)
    })
    .await
    .map_err(|e| format!("在文件管理器中显示任务异常: {e}"))?
}

// ---------- Global Quick Command Bar & Tray Popover (M4 unified snapshot + structured IDs) ----------

#[tauri::command]
pub fn desktop_open_quickbar(app: AppHandle) {
    show_quickbar(&app);
}

#[tauri::command]
pub fn desktop_hide_quickbar(app: AppHandle) {
    hide_quickbar(&app);
}

#[tauri::command]
pub fn desktop_hide_tray_popover(app: AppHandle) {
    hide_tray_popover(&app);
}

#[tauri::command]
pub fn desktop_set_quickbar_shortcut(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    shortcut: String,
) -> Result<String, String> {
    require_bundled_origin(&window)?;
    let clean = shortcut.trim().to_string();
    let previous = state.config.lock().unwrap().quick_bar_shortcut.clone();
    register_quickbar_shortcut(&app, &clean, Some(&previous))?;
    let cfg_clone = {
        let mut cfg = state.config.lock().unwrap();
        cfg.quick_bar_shortcut = clean.clone();
        save_config(&state.config_dir, &cfg)?;
        cfg.clone()
    };
    refresh_tray_menu(&app, &cfg_clone);
    Ok(clean)
}

#[tauri::command]
pub async fn desktop_quick_list_projects(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<QuickProjectsResponse, String> {
    require_bundled_origin(&window)?;
    let snap = build_workspace_snapshot(&state);
    let total_source_count = snap.sources.len();
    let online_sources: Vec<&WorkspaceSourceSnapshot> = snap
        .sources
        .iter()
        .filter(|s| s.status == ConnectionStatus::Online)
        .collect();
    let online_source_count = online_sources.len();

    let mut projects = Vec::new();
    for src in &snap.sources {
        let is_online = src.status == ConnectionStatus::Online;
        let is_local_host = crate::profiles::is_local_host_profile_kind(&src.kind);
        for p in &src.projects {
            projects.push(QuickProjectOption {
                profile_id: src.profile_id.clone(),
                runtime_id: src.runtime_id.clone(),
                profile_name: src.name.clone(),
                generation: src.generation,
                id: p.id.clone(),
                name: p.name.clone(),
                root: p.root.clone(),
                node_id: "local".to_string(),
                node_name: Some(src.name.clone()),
                online: is_online && p.online && !p.stale,
                stale: !is_online || p.stale,
                is_general: p.is_general,
                is_local_host,
            });
        }
    }

    let default_general_profile_id = state
        .config
        .lock()
        .unwrap()
        .default_general_profile_id
        .clone();

    let hub_name = match online_source_count {
        0 => None,
        1 => Some(online_sources[0].name.clone()),
        n => Some(format!("{n} 台设备在线")),
    };
    let error = if total_source_count == 0 {
        Some("工作空间尚未加入任何设备，请在工作空间首页添加并连接设备".to_string())
    } else if online_source_count == 0 {
        Some("当前所有已加入设备均离线或未就绪".to_string())
    } else {
        None
    };

    // Never silently default `active_project_id` to a "last used" project when unspecified!
    Ok(QuickProjectsResponse {
        connected: online_source_count > 0,
        online_source_count,
        total_source_count,
        hub_name,
        active_profile_id: snap.active_profile_id,
        active_project_id: None,
        default_general_profile_id,
        projects,
        error,
    })
}

#[tauri::command]
pub async fn desktop_quick_dispatch_task(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: QuickDispatchInput,
) -> Result<QuickDispatchResult, String> {
    require_bundled_origin(&window)?;
    let profile_id = input.profile_id.trim().to_string();
    let project_id = input.project_id.trim().to_string();
    if profile_id.is_empty() {
        return Err("请明确选择目标设备，不允许默认写入最近设备".to_string());
    }
    if project_id.is_empty() {
        return Err("请明确选择目标项目，不允许默认写入最近项目".to_string());
    }
    let prompt = input.prompt.trim();
    if prompt.is_empty() && input.attachment.is_none() {
        return Err("请输入任务内容或粘贴图片".to_string());
    }

    // Pin target `(base_url, runtime_id, generation)` + per-profile keychain token BEFORE writing.
    let (base_url, bound_runtime_id, pinned_gen) = state.registry.validate_write_target(
        &profile_id,
        input.runtime_id.as_deref(),
        input.generation,
        Some(&project_id),
        None,
    )?;
    let bearer = load_hub_password(&state.config_dir, &profile_id);
    let base = base_url.trim_end_matches('/');

    let mut staged_attachment_ids: Vec<String> = Vec::new();
    if let Some(att) = input.attachment {
        let bytes = BASE64
            .decode(att.base64.trim())
            .map_err(|e| format!("解析粘贴图片失败: {e}"))?;
        let upload_url = format!("{base}/api/uploads");
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(att.file_name)
            .mime_str(&att.mime_type)
            .map_err(|e| format!("构造上传附件失败: {e}"))?;
        let form = reqwest::multipart::Form::new().part("files", part);
        let up_res = apply_bearer_and_origin(
            state
                .bridge
                .client_for(&upload_url)
                .post(&upload_url)
                .timeout(Duration::from_secs(20))
                .multipart(form),
            base,
            bearer.as_deref(),
        )
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "结果未知，请刷新确认（上传附件超时）".to_string()
            } else {
                format!("上传图片附件失败: {e}")
            }
        })?;
        if !up_res.status().is_success() {
            return Err(format!(
                "上传图片附件返回 HTTP {}",
                up_res.status().as_u16()
            ));
        }
        let up_json = up_res.json::<Value>().await.unwrap_or_default();
        if let Some(arr) = up_json.get("attachments").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                    staged_attachment_ids.push(id.to_string());
                }
            }
        }
    }

    // Re-verify pinned generation before task creation so upload and dispatch stay atomically pinned to the same profile+generation!
    if state.registry.current_generation(&profile_id) != pinned_gen {
        return Err("目标设备连接代次已变更，已中止派发，请刷新后重试".to_string());
    }

    let proj_q: String = url::form_urlencoded::byte_serialize(project_id.as_bytes()).collect();
    let create_url = format!("{base}/api/tasks?project={proj_q}");
    let mode = match input.mode.as_deref() {
        Some("plan") => "plan",
        _ => "auto",
    };
    let mut payload = serde_json::json!({
        "initialPrompt": if prompt.is_empty() { "请查看附带的图片" } else { prompt },
        "mode": mode,
    });
    if !staged_attachment_ids.is_empty() {
        payload["stagedAttachmentIds"] = serde_json::json!(staged_attachment_ids);
    }

    let res = apply_bearer_and_origin(
        state
            .bridge
            .client_for(&create_url)
            .post(&create_url)
            .timeout(Duration::from_secs(20))
            .json(&payload),
        base,
        bearer.as_deref(),
    )
    .send()
    .await
    .map_err(|e| {
        if e.is_timeout() {
            "结果未知，请刷新确认（任务派发请求超时）".to_string()
        } else {
            format!("派发任务失败: {e}")
        }
    })?;

    if !res.status().is_success() {
        let err_text = res.text().await.unwrap_or_default();
        return Err(format!("派发任务失败：{err_text}"));
    }

    let body = res.json::<Value>().await.unwrap_or_default();
    let task_id = body
        .pointer("/detail/state/id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let title = body
        .pointer("/detail/state/title")
        .and_then(|v| v.as_str())
        .unwrap_or("新任务")
        .to_string();

    let _ = state.registry.trigger_refresh(&profile_id);
    hide_quickbar(&app);

    let profile_name = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.id == profile_id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| profile_id.clone())
    };
    let _ = app
        .notification()
        .builder()
        .title(format!("[{profile_name}] Mangosteen · 已异步派发任务"))
        .body(&title)
        .show();

    if input.open_main_window.unwrap_or(false) && !task_id.is_empty() {
        let _ = desktop_focus_task(
            app,
            window,
            state,
            Some(profile_id.clone()),
            Some(bound_runtime_id.clone()),
            Some(project_id.clone()),
            Some(task_id.clone()),
        )
        .await;
    }

    Ok(QuickDispatchResult {
        profile_id,
        runtime_id: bound_runtime_id,
        task_id,
        project_id,
        title,
    })
}

#[tauri::command]
pub async fn desktop_tray_snapshot(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<TraySnapshot, String> {
    require_bundled_origin(&window)?;
    let snap = build_workspace_snapshot(&state);
    let total_source_count = snap.sources.len();
    let online_sources: Vec<&WorkspaceSourceSnapshot> = snap
        .sources
        .iter()
        .filter(|s| s.status == ConnectionStatus::Online)
        .collect();
    let online_source_count = online_sources.len();

    let hub_name = match online_source_count {
        0 => None,
        1 => Some(online_sources[0].name.clone()),
        n => Some(format!("{n} 台设备在线")),
    };
    let hub_url = if online_source_count == 1 {
        Some(online_sources[0].url.clone())
    } else {
        None
    };

    let mut tasks = Vec::with_capacity(snap.merged_attention.len() + snap.merged_running.len());
    tasks.extend(snap.merged_attention);
    tasks.extend(snap.merged_running);

    let error = if total_source_count == 0 {
        Some("尚未加入任何设备到工作空间".to_string())
    } else if online_source_count == 0 {
        Some("当前没有在线设备".to_string())
    } else {
        None
    };

    Ok(TraySnapshot {
        connected: online_source_count > 0,
        online_source_count,
        total_source_count,
        hub_name,
        hub_url,
        badge_count: snap.badge_count,
        sources: snap.sources,
        tasks,
        elicitations: snap.merged_elicitations,
        error,
    })
}

#[tauri::command]
pub async fn desktop_tray_answer_elicitation(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: AnswerElicitationInput,
) -> Result<AnswerElicitationResult, String> {
    require_bundled_origin(&window)?;
    let profile_id = input.profile_id.trim().to_string();
    if profile_id.is_empty() {
        return Err("缺少目标设备标识 profileId".to_string());
    }

    let (base_url, _bound_rt, _pinned_gen) = match state.registry.validate_write_target(
        &profile_id,
        input.runtime_id.as_deref(),
        input.generation,
        None,
        Some((&input.run_id, &input.elicitation_id)),
    ) {
        Ok(target) => target,
        Err(code) if code == "ELICITATION_ALREADY_RESOLVED" => {
            let _ = state.registry.trigger_refresh(&profile_id);
            return Ok(AnswerElicitationResult {
                ok: false,
                conflict: true,
                unknown_outcome: false,
                message: Some("该确认项已在其他端处理，已刷新状态".to_string()),
            });
        }
        Err(err) => return Err(err),
    };

    let bearer = load_hub_password(&state.config_dir, &profile_id);
    let base = base_url.trim_end_matches('/');
    let run_id: String = url::form_urlencoded::byte_serialize(input.run_id.as_bytes()).collect();
    let elicit_id: String =
        url::form_urlencoded::byte_serialize(input.elicitation_id.as_bytes()).collect();
    let url = match input.project_id.as_deref().filter(|s| !s.is_empty()) {
        Some(pid) => {
            let pid_q: String = url::form_urlencoded::byte_serialize(pid.as_bytes()).collect();
            format!("{base}/api/runs/{run_id}/elicitations/{elicit_id}?project={pid_q}")
        }
        None => format!("{base}/api/runs/{run_id}/elicitations/{elicit_id}"),
    };

    let mut payload = serde_json::json!({ "action": input.action });
    if let Some(content) = input.content {
        payload["content"] = content;
    }

    let res = match apply_bearer_and_origin(
        state
            .bridge
            .client_for(&url)
            .post(&url)
            .timeout(Duration::from_secs(15))
            .json(&payload),
        base,
        bearer.as_deref(),
    )
    .send()
    .await
    {
        Ok(r) => r,
        Err(e) => {
            let _ = state.registry.trigger_refresh(&profile_id);
            if e.is_timeout() {
                return Ok(AnswerElicitationResult {
                    ok: false,
                    conflict: false,
                    unknown_outcome: true,
                    message: Some("结果未知，请刷新确认".to_string()),
                });
            }
            return Err(format!("提交确认失败: {e}"));
        }
    };

    let status = res.status().as_u16();
    let body_text = res.text().await.unwrap_or_default();
    let _ = state.registry.trigger_refresh(&profile_id);
    classify_elicitation_http_response(status, &body_text)
}

// ---------- Native Dialog ----------

#[tauri::command]
pub async fn desktop_pick_directory(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    let _ = resolve_caller_origin(&window, &state)?;
    let app_clone = app.clone();
    tokio::task::spawn_blocking(move || {
        let mut builder = app_clone.dialog().file().set_title("选择项目文件夹");
        if let Some(dir) = default_path.as_deref().filter(|s| !s.trim().is_empty()) {
            builder = builder.set_directory(dir);
        }
        Ok(builder.blocking_pick_folder().map(|p| p.to_string()))
    })
    .await
    .map_err(|e| format!("打开文件夹选择器失败: {e}"))?
}

// ---------- Unified Provisioning & Auto-Update ----------

#[tauri::command]
pub async fn desktop_detect_environment(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<DesktopEnvironmentInfo, String> {
    let _ = resolve_caller_origin(&window, &state)?;
    invalidate_wsl_distro_cache();
    Ok(detect_environment(Some(&app)).await)
}

async fn finish_provision_hub(
    app: &AppHandle,
    state: &DesktopAppState,
    provision: ProvisionResult,
    profile_id: Option<String>,
    name: String,
    patch: ProfileMetadataPatch,
    join_workspace: bool,
    save_err: &str,
) -> Result<ProvisionHubResponse, String> {
    finish_provision_hub_with_activate(
        app,
        state,
        provision,
        profile_id,
        name,
        patch,
        join_workspace,
        true,
        save_err,
    )
    .await
}

async fn finish_provision_hub_with_activate(
    app: &AppHandle,
    state: &DesktopAppState,
    provision: ProvisionResult,
    profile_id: Option<String>,
    name: String,
    mut patch: ProfileMetadataPatch,
    join_workspace: bool,
    activate: bool,
    save_err: &str,
) -> Result<ProvisionHubResponse, String> {
    let saved = {
        let mut cfg = state.config.lock().unwrap();
        patch.include_in_workspace = Some(false);
        let profile = upsert_profile_with_meta(
            &mut cfg,
            profile_id,
            name,
            provision.url.clone(),
            activate,
            patch,
        )?;
        save_config(&state.config_dir, &cfg)?;
        profile
    };

    if join_workspace {
        let bearer = load_hub_password(&state.config_dir, &saved.id);
        if let Ok((_eff_url, http_probe, cli_probe)) =
            probe_profile_cli_and_http(state, &saved, bearer.as_deref(), None).await
        {
            if http_probe.reachable && http_probe.authenticated {
                let cfg_snap = state.config.lock().unwrap().clone();
                if let IdentityCheckOutcome::Verified(rt) = evaluate_identity_and_capability(
                    &cfg_snap,
                    &saved,
                    &http_probe,
                    cli_probe.as_ref(),
                    false,
                ) {
                    {
                        let mut cfg = state.config.lock().unwrap();
                        if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == saved.id) {
                            p.runtime_id = Some(rt);
                            p.include_in_workspace = true;
                            let _ = save_config(&state.config_dir, &cfg);
                        }
                    }
                    spawn_profile_watcher(app.clone(), saved.id.clone());
                }
            }
        }
    }

    let cfg_clone = state.config.lock().unwrap().clone();
    refresh_tray_menu(app, &cfg_clone);
    emit_workspace_changed_and_badge(app);

    let profiles = build_profile_views(state);
    let view = profiles
        .iter()
        .find(|p| p.id == saved.id)
        .cloned()
        .ok_or_else(|| save_err.to_string())?;
    Ok(ProvisionHubResponse {
        provision,
        profile: view,
        profiles,
    })
}

#[tauri::command]
pub async fn desktop_provision_local_hub(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    port: Option<u16>,
) -> Result<ProvisionHubResponse, String> {
    require_bundled_origin(&window)?;
    let port = port.unwrap_or_else(default_local_hub_port);
    let local_kind = default_local_profile_kind();
    let local_name = default_local_profile_name().to_string();
    let provision = provision_local_mac_hub(&app, port).await?;
    let existing_id = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.kind == local_kind && profile_url_port(&p.url) == port)
            .map(|p| p.id.clone())
    };
    finish_provision_hub(
        &app,
        &state,
        provision,
        existing_id,
        local_name,
        ProfileMetadataPatch {
            kind: Some(local_kind),
            wsl_distro: Some(None),
            ssh_target: Some(None),
            ssh_remote_port: Some(None),
            use_ssh_tunnel: Some(false),
            ..Default::default()
        },
        true,
        "保存本机 Hub 配置失败",
    )
    .await
}

fn emit_oob_state(app: &AppHandle, status: &str, message: Option<String>) {
    let snapshot = OobStateSnapshot {
        state: status.to_string(),
        message,
    };
    if let Some(state) = app.try_state::<DesktopAppState>() {
        *state.oob_state.lock().unwrap() = snapshot.clone();
    }
    let _ = app.emit("desktop:oob-state", &snapshot);
}

/// Out-of-the-box local Runtime bootstrap executed automatically on Desktop launches
/// (both macOS and Windows) or on-demand retry: ensures the current host's default local device
/// (`LocalWindows` on Windows, `LocalMac` on macOS) is seeded, running, and joined to the workspace
/// even when other devices (such as WSL or SSH) are already configured—unless explicitly deleted.
pub async fn bootstrap_local_oob_on_startup(app: AppHandle) {
    bootstrap_local_oob_inner(app, false).await;
}

async fn bootstrap_local_oob_inner(app: AppHandle, force_manual: bool) {
    let state = app.state::<DesktopAppState>();
    let local_kind = default_local_profile_kind();
    let (had_any_profiles, existing_local_profile, should_create_local) = {
        let mut cfg = state.config.lock().unwrap();
        if force_manual && cfg.local_oob_dismissed {
            cfg.local_oob_dismissed = false;
            let _ = save_config(&state.config_dir, &cfg);
        }
        let local_prof = cfg
            .profiles
            .iter()
            .find(|p| p.kind == local_kind)
            .cloned();
        let should_create =
            force_manual || should_bootstrap_default_local_profile(&cfg, &local_kind);
        (!cfg.profiles.is_empty(), local_prof, should_create)
    };

    let sync_port = existing_local_profile
        .as_ref()
        .map(|p| profile_url_port(&p.url))
        .unwrap_or_else(default_local_hub_port);
    let sync_bearer = existing_local_profile
        .as_ref()
        .and_then(|p| load_hub_password(&state.config_dir, &p.id));
    let restarted_local =
        sync_local_bundled_seed_on_startup(&app, sync_port, sync_bearer.as_deref()).await;

    if let Some(local_prof) = existing_local_profile {
        if restarted_local {
            if local_prof.include_in_workspace {
                spawn_profile_watcher(app.clone(), local_prof.id);
            }
        } else if (local_prof.include_in_workspace || force_manual)
            && probe_hub_health(&local_prof.url).await.is_none()
        {
            let has_seed_or_bin =
                bundled_seed_binary_path(&app).is_some() || find_local_mgs_binary().is_some();
            if has_seed_or_bin {
                let opts = HubBootstrapOptions::simple("127.0.0.1", sync_port);
                if let Ok(p) = provision_or_upgrade_local_runtime(&app, None, &opts, false).await {
                    if p.ok && p.version.is_some() && local_prof.include_in_workspace {
                        spawn_profile_watcher(app.clone(), local_prof.id);
                    }
                }
            }
        }
        emit_oob_state(&app, "ready", None);
        return;
    }

    if !should_create_local {
        emit_oob_state(&app, "ready", None);
        return;
    }

    let show_foreground_status = !had_any_profiles || force_manual;
    if show_foreground_status {
        emit_oob_state(
            &app,
            "bootstrapping",
            Some("正在启动本机 Mangosteen 服务…".to_string()),
        );
    }

    let port = default_local_hub_port();
    let target_url = format!("http://127.0.0.1:{port}");
    let already_running = probe_hub_health(&target_url).await.is_some();
    let has_seed_or_bin =
        bundled_seed_binary_path(&app).is_some() || find_local_mgs_binary().is_some();

    if !already_running && !has_seed_or_bin {
        if show_foreground_status {
            emit_oob_state(
                &app,
                "error",
                Some("未找到内置或本机已安装的 mgs 服务二进制，请重新安装桌面端安装包。".to_string()),
            );
        } else {
            emit_oob_state(&app, "ready", None);
        }
        return;
    }

    let opts = HubBootstrapOptions::simple("127.0.0.1", port);
    let provision = if already_running {
        match provision_local_mac_hub(&app, port).await {
            Ok(p) => p,
            Err(err) => {
                if show_foreground_status {
                    emit_oob_state(&app, "error", Some(err));
                } else {
                    emit_oob_state(&app, "ready", None);
                }
                return;
            }
        }
    } else {
        // Offline-only OOB bootstrap: uses the bundled seed or local installed binary without
        // making unprompted GitHub network calls on startup.
        match provision_or_upgrade_local_runtime(&app, None, &opts, false).await {
            Ok(p) if p.ok && p.version.is_some() => p,
            Ok(_) => {
                if show_foreground_status {
                    emit_oob_state(
                        &app,
                        "error",
                        Some(format!(
                            "本机服务未能通过健康检查（127.0.0.1:{port}），请检查端口占用后重试。"
                        )),
                    );
                } else {
                    emit_oob_state(&app, "ready", None);
                }
                return;
            }
            Err(err) => {
                if show_foreground_status {
                    emit_oob_state(&app, "error", Some(err));
                } else {
                    emit_oob_state(&app, "ready", None);
                }
                return;
            }
        }
    };

    // Re-check that the user didn't add or dismiss the host's local profile while seeding was in progress.
    let still_needed = {
        let cfg = state.config.lock().unwrap();
        if force_manual {
            !cfg.profiles.iter().any(|p| p.kind == local_kind)
        } else {
            should_bootstrap_default_local_profile(&cfg, &local_kind)
        }
    };
    if !still_needed {
        emit_oob_state(&app, "ready", None);
        return;
    }

    let local_name = default_local_profile_name().to_string();
    match finish_provision_hub_with_activate(
        &app,
        &state,
        provision,
        None,
        local_name,
        ProfileMetadataPatch {
            kind: Some(local_kind),
            wsl_distro: Some(None),
            ssh_target: Some(None),
            ssh_remote_port: Some(None),
            use_ssh_tunnel: Some(false),
            ..Default::default()
        },
        true,
        !had_any_profiles,
        "自动接入本机 Hub 失败",
    )
    .await
    {
        Ok(_) => emit_oob_state(&app, "ready", None),
        Err(err) => {
            if show_foreground_status {
                emit_oob_state(&app, "error", Some(err));
            } else {
                emit_oob_state(&app, "ready", None);
            }
        }
    }
}

#[tauri::command]
pub async fn desktop_bootstrap_local_oob(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<(), String> {
    require_bundled_origin(&window)?;
    bootstrap_local_oob_inner(app, true).await;
    Ok(())
}

#[tauri::command]
pub async fn desktop_provision_wsl_hub(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: ProvisionWslHubInput,
) -> Result<ProvisionHubResponse, String> {
    require_bundled_origin(&window)?;
    let distro = validate_wsl_distro_name(&input.distro)?;
    let port = input.port.unwrap_or(4318);
    let allow_download = input.allow_download.unwrap_or(true);
    let provision = provision_wsl_hub(&app, &distro, port, allow_download).await?;
    let name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("本机 WSL ({distro})"));
    let existing_id = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| matches_wsl_profile(p, &distro, port))
            .map(|p| p.id.clone())
    };
    finish_provision_hub(
        &app,
        &state,
        provision,
        existing_id,
        name,
        ProfileMetadataPatch {
            kind: Some(HubProfileKind::LocalWsl),
            wsl_distro: Some(Some(distro)),
            ssh_target: Some(None),
            ssh_remote_port: Some(None),
            use_ssh_tunnel: Some(false),
            ..Default::default()
        },
        input.join_workspace.unwrap_or(true),
        "保存 WSL Hub 配置失败",
    )
    .await
}

#[tauri::command]
pub async fn desktop_provision_ssh_hub(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: ProvisionSshHubInput,
) -> Result<ProvisionHubResponse, String> {
    require_bundled_origin(&window)?;
    let ssh_target = validate_ssh_target(&input.ssh_target)?;
    let remote_port = input.remote_port.unwrap_or(4318);
    let use_tunnel = input.use_tunnel.unwrap_or(true);
    let provision = provision_ssh_hub(&app, &ssh_target, remote_port, use_tunnel).await?;

    let display_name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("SSH · {ssh_target}"));

    // Match strictly by BOTH ssh_target and remote_port so same-host different-port deployments stay distinct!
    let existing_id = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| matches_ssh_profile(p, &ssh_target, remote_port))
            .map(|p| p.id.clone())
    };
    let candidate_id = existing_id
        .clone()
        .unwrap_or_else(|| format!("hub-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]));

    let effective_url = if use_tunnel {
        let tunnel_mgr = state.ssh_tunnel.clone();
        let target_clone = ssh_target.clone();
        let pid_clone = candidate_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            tunnel_mgr.ensure_tunnel(&pid_clone, &target_clone, remote_port)
        })
        .await
        .map_err(|e| format!("SSH 隧道任务异常: {e}"))??
    } else {
        provision.url.clone()
    };

    let Some(_reachable) = wait_for_hub_reachable(&effective_url, Duration::from_secs(12)).await
    else {
        if use_tunnel {
            // Stop ONLY this candidate's tunnel — never affect any other active profile!
            state.ssh_tunnel.stop_profile(&candidate_id);
        }
        return Err(format!(
            "远端 SSH 部署已完成，但无法访问 Hub（{effective_url}）；请检查远端服务日志或防火墙配置"
        ));
    };

    finish_provision_hub(
        &app,
        &state,
        provision,
        Some(candidate_id),
        display_name,
        ProfileMetadataPatch {
            kind: Some(HubProfileKind::RemoteSsh),
            wsl_distro: Some(None),
            ssh_target: Some(Some(ssh_target)),
            ssh_remote_port: Some(Some(remote_port)),
            use_ssh_tunnel: Some(use_tunnel),
            ..Default::default()
        },
        input.join_workspace.unwrap_or(true),
        "保存 SSH Hub 配置失败",
    )
    .await
}

async fn fetch_live_mobile_export_status(
    state: &DesktopAppState,
    profile: &HubProfile,
) -> Option<MobileExportStatus> {
    let ephemeral_slot = if profile.kind == HubProfileKind::RemoteSsh
        && profile.use_ssh_tunnel
        && !profile.include_in_workspace
    {
        Some(format!("export-probe:{}", profile.id))
    } else {
        None
    };
    let effective_url =
        resolve_effective_profile_url(state, profile, ephemeral_slot.as_deref())
            .await
            .ok()?;
    let bearer = load_hub_password(&state.config_dir, &profile.id);
    let base = effective_url.trim_end_matches('/');
    let url = format!("{base}/api/hub/node-export");
    let resp = apply_bearer_and_origin(
        state
            .bridge
            .client_for(&url)
            .get(&url)
            .timeout(Duration::from_secs(5)),
        base,
        bearer.as_deref(),
    )
    .send()
    .await
    .ok();

    if let Some(slot) = ephemeral_slot {
        state.ssh_tunnel.stop_profile(&slot);
    }

    let res = resp?;
    if !res.status().is_success() {
        return None;
    }
    let val = res.json::<Value>().await.ok()?;
    Some(parse_mobile_export_status_json(&val))
}

/// 1-click install or legacy `mgs node` -> full Runtime migration for WSL2 or SSH devices.
/// Offline-safe when target already has up-to-date `mgs` and `forceUpgrade` is false.
#[tauri::command]
pub async fn desktop_migrate_device_runtime(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: MigrateDeviceRuntimeInput,
) -> Result<DeviceRuntimeProvisionResponse, String> {
    require_bundled_origin(&window)?;
    let validated = validate_migrate_device_input(&input)?;

    let (existing_id, candidate_id, provision, effective_url) = match validated.kind {
        HubProfileKind::LocalWsl => {
            let distro = validated.wsl_distro.as_deref().unwrap_or("");
            let existing = {
                let cfg = state.config.lock().unwrap();
                cfg.profiles
                    .iter()
                    .find(|p| matches_wsl_profile(p, distro, validated.port))
                    .map(|p| p.id.clone())
            };
            let cand = existing.clone().unwrap_or_else(|| {
                format!("hub-{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
            });
            let prov = provision_or_migrate_wsl_runtime(
                &app,
                None,
                distro,
                &validated.bootstrap_options,
                true,
            )
            .await?;
            let url = prov.url.clone();
            (existing, cand, prov, url)
        }
        HubProfileKind::RemoteSsh => {
            let ssh_target = validated.ssh_target.as_deref().unwrap_or("");
            let existing = {
                let cfg = state.config.lock().unwrap();
                cfg.profiles
                    .iter()
                    .find(|p| matches_ssh_profile(p, ssh_target, validated.port))
                    .map(|p| p.id.clone())
            };
            let cand = existing.clone().unwrap_or_else(|| {
                format!("hub-{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
            });
            let prov = provision_or_migrate_ssh_runtime(
                &app,
                None,
                ssh_target,
                &validated.bootstrap_options,
                validated.use_tunnel,
                true,
            )
            .await?;

            let eff = if validated.use_tunnel {
                let tunnel_mgr = state.ssh_tunnel.clone();
                let target_clone = ssh_target.to_string();
                let pid_clone = cand.clone();
                let remote_port = validated.port;
                tauri::async_runtime::spawn_blocking(move || {
                    tunnel_mgr.ensure_tunnel(&pid_clone, &target_clone, remote_port)
                })
                .await
                .map_err(|e| format!("SSH 隧道任务异常: {e}"))??
            } else {
                prov.url.clone()
            };
            (existing, cand, prov, eff)
        }
        _ => return Err("仅支持 WSL2 或 SSH 设备一键迁移".to_string()),
    };

    let bearer = existing_id
        .as_deref()
        .and_then(|id| load_hub_password(&state.config_dir, id));
    let http_probe =
        wait_for_hub_probe_with_scope_local(&effective_url, bearer.as_deref(), Duration::from_secs(15))
            .await;

    if !http_probe.reachable {
        if validated.kind == HubProfileKind::RemoteSsh && validated.use_tunnel && existing_id.is_none() {
            state.ssh_tunnel.stop_profile(&candidate_id);
        }
        return Err(http_probe.error.unwrap_or_else(|| {
            format!("Runtime 迁移脚本已执行，但无法访问 {effective_url}/api/health，请检查服务日志与端口")
        }));
    }

    if http_probe.authenticated && !http_probe.supports_scope_local() {
        return Err(
            "目标服务已启动，但仍未声明 scope-local 能力（可能仍为旧版二进制或源码仓库未更新），请升级后再试"
                .to_string(),
        );
    }

    let cli_probe = if http_probe.authenticated {
        match validated.kind {
            HubProfileKind::LocalWsl => {
                if let Some(d) = validated.wsl_distro.clone() {
                    tauri::async_runtime::spawn_blocking(move || {
                        crate::provisioner::probe_wsl_cli_status(&d)
                    })
                    .await
                    .ok()
                    .and_then(Result::ok)
                } else {
                    None
                }
            }
            HubProfileKind::RemoteSsh => {
                if let Some(t) = validated.ssh_target.clone() {
                    tauri::async_runtime::spawn_blocking(move || probe_ssh_cli_status(&t))
                        .await
                        .ok()
                        .and_then(Result::ok)
                } else {
                    None
                }
            }
            _ => None,
        }
    } else {
        None
    };

    let saved = {
        let mut cfg = state.config.lock().unwrap();
        let patch = ProfileMetadataPatch {
            kind: Some(validated.kind.clone()),
            wsl_distro: Some(validated.wsl_distro.clone()),
            ssh_target: Some(validated.ssh_target.clone()),
            ssh_remote_port: Some(if validated.kind == HubProfileKind::RemoteSsh {
                Some(validated.port)
            } else {
                None
            }),
            use_ssh_tunnel: Some(validated.use_tunnel),
            ..Default::default()
        };
        let profile = upsert_profile_with_meta(
            &mut cfg,
            Some(candidate_id.clone()),
            validated.display_name.clone(),
            provision.url.clone(),
            true,
            patch,
        )?;
        save_config(&state.config_dir, &cfg)?;
        profile
    };

    if validated.join_workspace && http_probe.authenticated {
        let cfg_snap = state.config.lock().unwrap().clone();
        match evaluate_identity_and_capability(
            &cfg_snap,
            &saved,
            &http_probe,
            cli_probe.as_ref(),
            false,
        ) {
            IdentityCheckOutcome::Verified(rt) => {
                {
                    let mut cfg = state.config.lock().unwrap();
                    if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == saved.id) {
                        p.runtime_id = Some(rt);
                        p.include_in_workspace = true;
                        save_config(&state.config_dir, &cfg)?;
                    }
                }
                spawn_profile_watcher(app.clone(), saved.id.clone());
            }
            IdentityCheckOutcome::UpgradeRequired(msg) => return Err(msg),
            IdentityCheckOutcome::DuplicateRuntime {
                existing_profile_name,
                ..
            } => {
                return Err(format!(
                    "该设备运行时已绑定至已有配置「{existing_profile_name}」，请直接使用已有连接"
                ));
            }
            IdentityCheckOutcome::IdentityMismatch { message, .. } => return Err(message),
        }
    } else if saved.include_in_workspace {
        spawn_profile_watcher(app.clone(), saved.id.clone());
    }

    let mut keepalive_status = None;
    let mut keepalive_error = None;
    if validated.kind == HubProfileKind::LocalWsl && validated.enable_wsl_keepalive {
        if let Some(distro) = validated.wsl_distro.clone() {
            match tauri::async_runtime::spawn_blocking(move || set_wsl_keepalive(&distro, true))
                .await
                .map_err(|e| format!("配置 WSL 登录保活任务异常: {e}"))
                .and_then(|r| r)
            {
                Ok(ka) => {
                    {
                        let mut cfg = state.config.lock().unwrap();
                        if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == saved.id) {
                            p.wsl_keepalive_enabled = true;
                            let _ = save_config(&state.config_dir, &cfg);
                        }
                    }
                    state.registry.update_keepalive_status(&saved.id, ka.clone());
                    keepalive_status = Some(ka);
                }
                Err(err) => {
                    let _ = app.emit(
                        "desktop:provision-log",
                        crate::provisioner::ProvisionLogEvent {
                            line: format!("提示：开启 WSL 登录保活未成功（不影响 Runtime 运行）：{err}"),
                            stream: "stderr".to_string(),
                            profile_id: None,
                        },
                    );
                    keepalive_error = Some(err);
                }
            }
        }
    }

    let mut final_provision = provision;
    if final_provision.version.is_none() {
        final_provision.version = http_probe.hub_version.clone();
    }

    let cfg_clone = state.config.lock().unwrap().clone();
    refresh_tray_menu(&app, &cfg_clone);
    emit_workspace_changed_and_badge(&app);

    let profiles = build_profile_views(&state);
    let profile = profiles
        .iter()
        .find(|p| p.id == saved.id)
        .cloned()
        .ok_or_else(|| "读取迁移后的设备配置失败".to_string())?;
    Ok(DeviceRuntimeProvisionResponse {
        profile,
        profiles,
        snapshot: build_workspace_snapshot(&state),
        provision: final_provision,
        keepalive_status,
        keepalive_error,
    })
}

/// 1-click upgrade for an existing `upgrade_required` (or online) WSL/SSH/local Runtime profile.
/// Preserves existing bind host/port, projects, and node export config; never clobbers source installs.
#[tauri::command]
pub async fn desktop_upgrade_device_runtime(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    profile_id: String,
) -> Result<DeviceRuntimeProvisionResponse, String> {
    require_bundled_origin(&window)?;
    let clean_id = profile_id.trim();
    if clean_id.is_empty() {
        return Err("缺少目标设备配置 ID (profileId)".to_string());
    }

    let profile = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.id == clean_id)
            .cloned()
            .ok_or_else(|| "未找到目标 Hub 配置".to_string())?
    };

    let (provision, effective_url) = match profile.kind {
        HubProfileKind::LocalWsl => {
            let distro = profile
                .wsl_distro
                .clone()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "该 WSL2 配置缺少发行版名称，无法自动升级".to_string())?;
            let port = profile_url_port(&profile.url);
            let opts = HubBootstrapOptions {
                host: "127.0.0.1".to_string(),
                port,
                force_upgrade: true,
                migrate_legacy_node: false,
                enable_mobile_export: false,
                allow_insecure_lan: false,
                ssh_forward: None,
                preserve_existing_bind: true,
            };
            let prov = provision_or_migrate_wsl_runtime(
                &app,
                Some(profile.id.as_str()),
                &distro,
                &opts,
                true,
            )
            .await?;
            let eff = prov.url.clone();
            (prov, eff)
        }
        HubProfileKind::RemoteSsh => {
            let ssh_target = profile
                .ssh_target
                .clone()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "该 SSH 配置缺少 SSH 主机名，无法自动升级".to_string())?;
            let port = profile
                .ssh_remote_port
                .unwrap_or_else(|| profile_url_port(&profile.url));
            let bind_host = if profile.use_ssh_tunnel {
                "127.0.0.1"
            } else {
                "0.0.0.0"
            };
            let opts = HubBootstrapOptions {
                host: bind_host.to_string(),
                port,
                force_upgrade: true,
                migrate_legacy_node: false,
                enable_mobile_export: false,
                allow_insecure_lan: false,
                ssh_forward: None,
                preserve_existing_bind: true,
            };
            let prov = provision_or_migrate_ssh_runtime(
                &app,
                Some(profile.id.as_str()),
                &ssh_target,
                &opts,
                profile.use_ssh_tunnel,
                true,
            )
            .await?;
            let eff = resolve_effective_profile_url(&state, &profile, None).await?;
            (prov, eff)
        }
        HubProfileKind::LocalMac | HubProfileKind::LocalWindows => {
            let port = profile_url_port(&profile.url);
            let opts = HubBootstrapOptions {
                host: "127.0.0.1".to_string(),
                port,
                force_upgrade: true,
                migrate_legacy_node: false,
                enable_mobile_export: false,
                allow_insecure_lan: false,
                ssh_forward: None,
                preserve_existing_bind: true,
            };
            let prov = provision_or_upgrade_local_runtime(
                &app,
                Some(profile.id.as_str()),
                &opts,
                true,
            )
            .await?;
            let eff = prov.url.clone();
            (prov, eff)
        }
        HubProfileKind::ManualUrl => {
            return Err(
                "手动 URL 配置缺少本机/WSL/SSH 执行通道，请在目标主机执行升级脚本或改用 WSL / SSH 设备配置"
                    .to_string(),
            );
        }
    };

    let bearer = load_hub_password(&state.config_dir, &profile.id);
    let http_probe =
        wait_for_hub_probe_with_scope_local(&effective_url, bearer.as_deref(), Duration::from_secs(15))
            .await;

    if !http_probe.reachable {
        return Err(http_probe.error.unwrap_or_else(|| {
            format!("升级完成但健康检查超时（{effective_url}/api/health 不可达），请检查远端服务日志")
        }));
    }
    if http_probe.authenticated && !http_probe.supports_scope_local() {
        return Err(
            "服务重启后仍未声明 scope-local 能力；若该设备为源码仓库安装模式，请在仓库执行 git pull && bun install 后重启服务"
                .to_string(),
        );
    }

    // Bind runtimeId if previously unbound and valid, then refresh/restart watcher cleanly.
    if http_probe.authenticated {
        let cli_probe = match profile.kind {
            HubProfileKind::LocalWsl => {
                if let Some(d) = profile.wsl_distro.clone() {
                    tauri::async_runtime::spawn_blocking(move || {
                        crate::provisioner::probe_wsl_cli_status(&d)
                    })
                    .await
                    .ok()
                    .and_then(Result::ok)
                } else {
                    None
                }
            }
            HubProfileKind::RemoteSsh => {
                if let Some(t) = profile.ssh_target.clone() {
                    tauri::async_runtime::spawn_blocking(move || probe_ssh_cli_status(&t))
                        .await
                        .ok()
                        .and_then(Result::ok)
                } else {
                    None
                }
            }
            HubProfileKind::LocalMac | HubProfileKind::LocalWindows => {
                tauri::async_runtime::spawn_blocking(probe_local_cli_status)
                    .await
                    .ok()
                    .and_then(Result::ok)
            }
            HubProfileKind::ManualUrl => None,
        };
        let cfg_snap = state.config.lock().unwrap().clone();
        if let IdentityCheckOutcome::Verified(rt) = evaluate_identity_and_capability(
            &cfg_snap,
            &profile,
            &http_probe,
            cli_probe.as_ref(),
            false,
        ) {
            let mut cfg = state.config.lock().unwrap();
            if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == profile.id) {
                if p.runtime_id.is_none() {
                    p.runtime_id = Some(rt);
                    let _ = save_config(&state.config_dir, &cfg);
                }
            }
        }
    }

    if profile.include_in_workspace {
        spawn_profile_watcher(app.clone(), profile.id.clone());
    }

    let mut final_provision = provision;
    if final_provision.version.is_none() {
        final_provision.version = http_probe.hub_version.clone();
    }

    let cfg_clone = state.config.lock().unwrap().clone();
    refresh_tray_menu(&app, &cfg_clone);
    emit_workspace_changed_and_badge(&app);

    let profiles = build_profile_views(&state);
    let updated_view = profiles
        .iter()
        .find(|p| p.id == profile.id)
        .cloned()
        .ok_or_else(|| "读取升级后的设备配置失败".to_string())?;
    Ok(DeviceRuntimeProvisionResponse {
        profile: updated_view,
        profiles,
        snapshot: build_workspace_snapshot(&state),
        provision: final_provision,
        keepalive_status: None,
        keepalive_error: None,
    })
}

/// 1-click enable, disable, or configure outbound mobile export (`mgs node export`) on an existing Runtime.
#[tauri::command]
pub async fn desktop_set_mobile_export(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: SetMobileExportInput,
) -> Result<SetMobileExportResponse, String> {
    require_bundled_origin(&window)?;
    let (profile_id, opts) = validate_set_mobile_export_input(&input)?;

    let profile = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.id == profile_id)
            .cloned()
            .ok_or_else(|| "未找到目标 Hub 配置".to_string())?
    };

    let (logs, cli_export_json) = match profile.kind {
        HubProfileKind::LocalWsl => {
            let distro = profile
                .wsl_distro
                .clone()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "该 WSL2 配置缺少发行版名称".to_string())?;
            run_mobile_export_on_wsl(&app, Some(profile.id.as_str()), &distro, &opts).await?
        }
        HubProfileKind::RemoteSsh => {
            let ssh_target = profile
                .ssh_target
                .clone()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "该 SSH 配置缺少 SSH 主机名".to_string())?;
            run_mobile_export_on_ssh(&app, Some(profile.id.as_str()), &ssh_target, &opts).await?
        }
        HubProfileKind::LocalMac | HubProfileKind::LocalWindows => {
            run_mobile_export_local(&app, Some(profile.id.as_str()), &opts).await?
        }
        HubProfileKind::ManualUrl => {
            if is_loopback_hub_url(&profile.url) {
                run_mobile_export_local(&app, Some(profile.id.as_str()), &opts).await?
            } else {
                return Err(
                    "该手动 URL 配置未关联本机/WSL/SSH 执行通道，请在目标设备运行 mgs node export 命令"
                        .to_string(),
                );
            }
        }
    };

    // Refresh live `GET /api/hub/node-export` from the target Runtime, falling back to CLI JSON if unreachable.
    let live_status = fetch_live_mobile_export_status(&state, &profile).await;
    let mobile_export_status = live_status.unwrap_or_else(|| {
        cli_export_json
            .as_ref()
            .map(parse_mobile_export_status_json)
            .unwrap_or_else(|| MobileExportStatus {
                state: if opts.enabled {
                    "disconnected".to_string()
                } else {
                    "disabled".to_string()
                },
                enabled: opts.enabled,
                connected: false,
                node_id: opts.node_id.clone(),
                hub_url: opts.hub_url.clone(),
                error: None,
            })
    });

    let _ = state.registry.trigger_refresh(&profile.id);
    emit_workspace_changed_and_badge(&app);

    let mut snapshot = build_workspace_snapshot(&state);
    if let Some(src) = snapshot
        .sources
        .iter_mut()
        .find(|s| s.profile_id == profile.id)
    {
        src.mobile_export_status = mobile_export_status.clone();
    }

    let profiles = build_profile_views(&state);
    let updated_view = profiles
        .into_iter()
        .find(|p| p.id == profile.id)
        .ok_or_else(|| "读取更新后的设备配置失败".to_string())?;

    Ok(SetMobileExportResponse {
        profile: updated_view,
        mobile_export_status,
        snapshot,
        logs,
    })
}

async fn confirm_native_node_provisioning(
    app: &AppHandle,
    target_desc: String,
    hub_url: String,
    node_id: String,
) -> Result<(), String> {
    let app_clone = app.clone();
    let approved = tauri::async_runtime::spawn_blocking(move || {
        let message = format!(
            "当前工作台请求将目标环境接入主控 Hub（手机 / 聚合入口）：\n\n• 目标环境：{target_desc}\n• 节点 ID：{node_id}\n• 目标主控 Hub：{hub_url}\n\n确认后将使用你的本机权限执行配置：\n• 若目标环境已安装或运行完整 Mangosteen Runtime，将仅保存凭据并启用出站共享（mgs node export enable），不会重复安装 mgs node 服务；\n• 若目标环境尚未部署完整 Runtime，将以无头执行节点（mgs node）模式安装并连接。\n\n仅在你信任上述主控服务器时允许。"
        );
        app_clone
            .dialog()
            .message(message)
            .title("确认开启节点共享 / 接入执行节点")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "允许配置".to_string(),
                "取消".to_string(),
            ))
            .blocking_show()
    })
    .await
    .map_err(|e| format!("弹出确认对话框失败: {e}"))?;
    if !approved {
        return Err("已取消节点共享 / 执行节点配置".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_provision_wsl_node(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: ProvisionWslNodeInput,
) -> Result<ProvisionResult, String> {
    let _ = resolve_caller_origin(&window, &state)?;
    let clean_hub_url = normalize_hub_url(&input.hub_url)?;
    let distro = validate_wsl_distro_name(&input.distro)?;
    confirm_native_node_provisioning(
        &app,
        format!("本机 WSL2 ({distro})"),
        clean_hub_url.clone(),
        input.node_id.clone(),
    )
    .await?;
    let result = provision_wsl_node(
        &app,
        &distro,
        &clean_hub_url,
        &input.node_id,
        &input.token,
        input.allow_insecure_lan.unwrap_or(false),
    )
    .await?;
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.node_wsl_map
            .insert(input.node_id.trim().to_string(), distro);
        let _ = save_config(&state.config_dir, &cfg);
    }
    Ok(result)
}

#[tauri::command]
pub async fn desktop_provision_ssh_node(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: ProvisionSshNodeInput,
) -> Result<ProvisionResult, String> {
    let _ = resolve_caller_origin(&window, &state)?;
    let clean_hub_url = normalize_hub_url(&input.hub_url)?;
    if is_loopback_hub_url(&clean_hub_url) {
        return Err("远端 SSH 节点无法回连回环地址（127.0.0.1 / localhost），请填写主控 Hub 的局域网或 Tailscale 可达地址".to_string());
    }
    let ssh_target = validate_ssh_target(&input.ssh_target)?;
    confirm_native_node_provisioning(
        &app,
        format!("SSH 远端主机 ({ssh_target})"),
        clean_hub_url.clone(),
        input.node_id.clone(),
    )
    .await?;
    provision_ssh_node(
        &app,
        &ssh_target,
        &clean_hub_url,
        &input.node_id,
        &input.token,
        input.allow_insecure_lan.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn desktop_provision_local_node(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: ProvisionLocalNodeInput,
) -> Result<ProvisionResult, String> {
    let _ = resolve_caller_origin(&window, &state)?;
    let clean_hub_url = normalize_hub_url(&input.hub_url)?;
    if is_loopback_hub_url(&clean_hub_url) {
        return Err("本机作为执行节点接入远程主控 Hub 时不能使用 127.0.0.1 / localhost，请填写主控 Hub 的局域网或 Tailscale 可达地址".to_string());
    }
    let host_label = if cfg!(target_os = "macos") {
        "当前 Mac 本机"
    } else {
        "当前本机"
    };
    confirm_native_node_provisioning(
        &app,
        host_label.to_string(),
        clean_hub_url.clone(),
        input.node_id.clone(),
    )
    .await?;
    provision_local_node(
        &app,
        &clean_hub_url,
        &input.node_id,
        &input.token,
        input.allow_insecure_lan.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn desktop_check_update(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<DesktopUpdateCheckResult, String> {
    let _ = resolve_caller_origin(&window, &state)?;
    Ok(check_desktop_update().await)
}

async fn sync_app_settings_to_all_online_state(
    state: &DesktopAppState,
) -> crate::app_settings::AppSyncReport {
    let cfg = state.config.lock().unwrap().clone();
    let mcp_file = crate::app_settings::load_desktop_mcp(&state.config_dir);
    let mut targets = Vec::new();
    for p in cfg.profiles.iter().filter(|p| p.include_in_workspace) {
        if let Some(route) = state.bridge.route_for(&p.id, BridgeRouteMode::Local) {
            targets.push((p.id.clone(), p.name.clone(), route.base_url, route.bearer_token));
        }
    }
    let mut report = crate::app_settings::AppSyncReport::default();
    let mut join_set = tokio::task::JoinSet::new();
    for (pid, pname, base_url, bearer) in targets {
        let client = state.bridge.client.clone();
        let cfg_c = cfg.clone();
        let mcp_c = mcp_file.clone();
        join_set.spawn(async move {
            let res = crate::app_settings::sync_app_settings_to_profile(
                &client,
                &base_url,
                bearer.as_deref(),
                &pid,
                &cfg_c,
                &mcp_c,
            )
            .await;
            (pid, pname, res)
        });
    }
    let mut ownership_updates: Vec<(String, Vec<String>)> = Vec::new();
    while let Some(res) = join_set.join_next().await {
        match res {
            Ok((pid, _, Ok(owned_opt))) => {
                report.synced_count += 1;
                if let Some(owned) = owned_opt {
                    ownership_updates.push((pid, owned));
                }
            }
            Ok((_, pname, Err(_))) => report.failed_profiles.push(pname),
            Err(_) => {}
        }
    }
    if !ownership_updates.is_empty() {
        let _guard = state.config.lock().unwrap();
        let mut live_mcp = crate::app_settings::load_desktop_mcp(&state.config_dir);
        for (pid, owned) in ownership_updates {
            if owned.is_empty() {
                live_mcp.managed_by_profile.remove(&pid);
            } else {
                live_mcp.managed_by_profile.insert(pid, owned);
            }
        }
        let _ = crate::app_settings::save_desktop_mcp(&state.config_dir, &live_mcp);
    }
    report
}

#[tauri::command]
pub fn desktop_get_app_preferences(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<crate::app_settings::DesktopAppPreferencesView, String> {
    require_bundled_origin(&window)?;
    let cfg = state.config.lock().unwrap();
    Ok(crate::app_settings::build_app_preferences_view(&cfg))
}

#[tauri::command]
pub async fn desktop_update_app_preferences(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: crate::app_settings::UpdateAppPreferencesInput,
) -> Result<crate::app_settings::UpdateAppPreferencesResponse, String> {
    require_bundled_origin(&window)?;
    let should_sync = input.output_language.is_some()
        || input.webhook_enabled.is_some()
        || input.webhook_url.is_some()
        || input.public_base_url.is_some();
    let should_notify_feishu =
        input.default_general_profile_id.is_some() || input.public_base_url.is_some();
    let view = {
        let mut cfg = state.config.lock().unwrap();
        crate::app_settings::apply_preferences_update(&mut cfg, input)?;
        save_config(&state.config_dir, &cfg)?;
        crate::app_settings::build_app_preferences_view(&cfg)
    };
    if should_notify_feishu {
        state.feishu_manager.notify_devices_changed(&state);
    }
    let sync = if should_sync {
        sync_app_settings_to_all_online_state(&state).await
    } else {
        crate::app_settings::AppSyncReport::default()
    };
    Ok(crate::app_settings::UpdateAppPreferencesResponse {
        preferences: view,
        sync,
    })
}

#[tauri::command]
pub async fn desktop_test_webhook(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    webhook_url: String,
    public_base_url: Option<String>,
) -> Result<crate::app_settings::WebhookTestResult, String> {
    require_bundled_origin(&window)?;
    crate::app_settings::send_test_webhook(
        &state.bridge.direct_client,
        &webhook_url,
        public_base_url.as_deref().unwrap_or(""),
    )
    .await
}

#[tauri::command]
pub fn desktop_list_mcp_servers(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<crate::app_settings::DesktopMcpListResponse, String> {
    require_bundled_origin(&window)?;
    let file = crate::app_settings::load_desktop_mcp(&state.config_dir);
    Ok(crate::app_settings::DesktopMcpListResponse {
        managed: file.managed,
        servers: file
            .servers
            .iter()
            .map(crate::app_settings::sanitize_mcp_server)
            .collect(),
        sync: None,
    })
}

#[tauri::command]
pub async fn desktop_upsert_mcp_server(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: crate::app_settings::UpsertDesktopMcpServerInput,
) -> Result<crate::app_settings::DesktopMcpListResponse, String> {
    require_bundled_origin(&window)?;
    let (managed, servers) = {
        let _guard = state.config.lock().unwrap();
        let mut file = crate::app_settings::load_desktop_mcp(&state.config_dir);
        crate::app_settings::upsert_desktop_mcp(&mut file, input)?;
        crate::app_settings::save_desktop_mcp(&state.config_dir, &file)?;
        (
            file.managed,
            file.servers
                .iter()
                .map(crate::app_settings::sanitize_mcp_server)
                .collect(),
        )
    };
    let sync = sync_app_settings_to_all_online_state(&state).await;
    Ok(crate::app_settings::DesktopMcpListResponse {
        managed,
        servers,
        sync: Some(sync),
    })
}

#[tauri::command]
pub async fn desktop_delete_mcp_server(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    id: String,
) -> Result<crate::app_settings::DesktopMcpListResponse, String> {
    require_bundled_origin(&window)?;
    let (managed, servers) = {
        let _guard = state.config.lock().unwrap();
        let mut file = crate::app_settings::load_desktop_mcp(&state.config_dir);
        crate::app_settings::delete_desktop_mcp(&mut file, id.trim());
        crate::app_settings::save_desktop_mcp(&state.config_dir, &file)?;
        (
            file.managed,
            file.servers
                .iter()
                .map(crate::app_settings::sanitize_mcp_server)
                .collect(),
        )
    };
    let sync = sync_app_settings_to_all_online_state(&state).await;
    Ok(crate::app_settings::DesktopMcpListResponse {
        managed,
        servers,
        sync: Some(sync),
    })
}

#[tauri::command]
pub async fn desktop_test_mcp_server(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    id: String,
    profile_id: String,
) -> Result<serde_json::Value, String> {
    require_bundled_origin(&window)?;
    let route = state
        .bridge
        .route_for(profile_id.trim(), BridgeRouteMode::Local)
        .ok_or_else(|| "目标设备当前未在线，无法测试 MCP 连通性".to_string())?;
    let cfg = state.config.lock().unwrap().clone();
    let mcp_file = crate::app_settings::load_desktop_mcp(&state.config_dir);
    if let Some(owned) = crate::app_settings::sync_app_settings_to_profile(
        &state.bridge.client,
        &route.base_url,
        route.bearer_token.as_deref(),
        profile_id.trim(),
        &cfg,
        &mcp_file,
    )
    .await?
    {
        let _guard = state.config.lock().unwrap();
        let mut live_mcp = crate::app_settings::load_desktop_mcp(&state.config_dir);
        if owned.is_empty() {
            live_mcp.managed_by_profile.remove(profile_id.trim());
        } else {
            live_mcp
                .managed_by_profile
                .insert(profile_id.trim().to_string(), owned);
        }
        let _ = crate::app_settings::save_desktop_mcp(&state.config_dir, &live_mcp);
    }

    let url = format!(
        "{}/api/hub/mcp/{}/test",
        route.base_url.trim_end_matches('/'),
        id.trim()
    );
    let mut req = state
        .bridge
        .client
        .post(&url)
        .timeout(std::time::Duration::from_secs(20));
    if let Some(tok) = route.bearer_token.as_deref().filter(|t| !t.trim().is_empty()) {
        req = req.header("Authorization", format!("Bearer {}", tok.trim()));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("MCP 连通性测试请求失败: {e}"))?;
    let status = resp.status();
    let body = resp
        .json::<serde_json::Value>()
        .await
        .unwrap_or_else(|_| serde_json::json!({ "ok": false, "error": format!("HTTP {}", status.as_u16()) }));
    if !status.is_success() {
        let msg = body
            .get("error")
            .and_then(|e| e.get("message").or(Some(e)))
            .and_then(|v| v.as_str())
            .unwrap_or("MCP 测试失败");
        return Err(msg.to_string());
    }
    Ok(body)
}

#[tauri::command]
pub async fn desktop_sync_app_settings(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<crate::app_settings::AppSyncReport, String> {
    require_bundled_origin(&window)?;
    Ok(sync_app_settings_to_all_online_state(&state).await)
}

#[tauri::command]
pub fn desktop_get_feishu_settings(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<crate::feishu_daemon::DesktopFeishuSettingsView, String> {
    require_bundled_origin(&window)?;
    Ok(state.feishu_manager.build_view(&state))
}

#[tauri::command]
pub async fn desktop_update_feishu_settings(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: crate::feishu_daemon::UpdateDesktopFeishuInput,
) -> Result<crate::feishu_daemon::DesktopFeishuSettingsView, String> {
    require_bundled_origin(&window)?;
    crate::feishu_daemon::update_feishu_config_and_reconcile(&app, &state, input).await
}

#[tauri::command]
pub async fn desktop_test_feishu(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<serde_json::Value, String> {
    require_bundled_origin(&window)?;
    state.feishu_manager.send_test().await?;
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn desktop_clear_feishu_focus(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    task_id: String,
) -> Result<crate::feishu_daemon::DesktopFeishuSettingsView, String> {
    require_bundled_origin(&window)?;
    state.feishu_manager.clear_focus(task_id.trim()).await?;
    Ok(state.feishu_manager.build_view(&state))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_profile(id: &str, name: &str, runtime_id: Option<&str>) -> HubProfile {
        HubProfile {
            id: id.into(),
            name: name.into(),
            url: "http://127.0.0.1:4318".into(),
            kind: HubProfileKind::LocalWsl,
            wsl_distro: Some("Ubuntu-22.04".into()),
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: false,
            runtime_id: runtime_id.map(ToString::to_string),
            include_in_workspace: false,
            wsl_keepalive_enabled: false,
            fallback_bridge_port: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn distinguishes_bundled_tauri_urls_from_loopback_hub_bridge() {
        assert!(is_bundled_tauri_url(
            &Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(is_bundled_tauri_url(
            &Url::parse("http://tauri.localhost/quickbar.html").unwrap()
        ));
        assert!(is_bundled_tauri_url(
            &Url::parse("https://tauri.localhost/tray.html").unwrap()
        ));
        assert!(!is_bundled_tauri_url(
            &Url::parse("http://p-abc123456789.localhost:43180/").unwrap()
        ));
        assert!(!is_bundled_tauri_url(
            &Url::parse("http://127.0.0.1:43180/").unwrap()
        ));
    }

    #[test]
    fn matches_hub_origins_strictly_for_credential_binding() {
        assert!(same_url_origin(
            "http://192.168.1.10:4318",
            "http://192.168.1.10:4318/"
        ));
        assert!(same_url_origin(
            "https://hub.example.com",
            "https://hub.example.com:443"
        ));
        assert!(!same_url_origin(
            "http://192.168.1.10:4318",
            "http://192.168.1.11:4318"
        ));
        assert!(!same_url_origin(
            "http://192.168.1.10:4318",
            "http://192.168.1.10:4319"
        ));
        assert!(!same_url_origin(
            "http://hub.example.com",
            "https://hub.example.com"
        ));
    }

    #[test]
    fn locks_detail_page_ipc_commands_strictly_to_calling_window_profile() {
        let route = BridgeRouteSnapshot {
            host: "p-111111111111.localhost".into(),
            port: 43180,
            profile_id: "hub-wsl".into(),
            profile_name: "WSL".into(),
            runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
            generation: 1,
            mode: BridgeRouteMode::Local,
            base_url: "http://127.0.0.1:4318".into(),
            bearer_token: None,
        };
        let detail_caller = CallerOrigin::Bridge(route);

        // Omitting profileId/runtimeId locks to the calling window's own bound profile.
        assert_eq!(
            validate_detail_window_target(&detail_caller, None, None).unwrap(),
            (
                Some("hub-wsl".into()),
                Some("11111111-1111-4111-8111-111111111111".into())
            )
        );
        // Matching profileId/runtimeId succeeds.
        assert!(validate_detail_window_target(
            &detail_caller,
            Some("hub-wsl"),
            Some("11111111-1111-4111-8111-111111111111")
        )
        .is_ok());
        // Attempting to specify ANOTHER profile or runtime from a detail page is strictly blocked!
        assert!(validate_detail_window_target(&detail_caller, Some("hub-ubuntu"), None).is_err());
        assert!(validate_detail_window_target(
            &detail_caller,
            None,
            Some("22222222-2222-4222-8222-222222222222")
        )
        .is_err());

        // Bundled UI may target any explicit profile.
        assert_eq!(
            validate_detail_window_target(&CallerOrigin::Bundled, Some("hub-ubuntu"), None)
                .unwrap(),
            (Some("hub-ubuntu".into()), None)
        );
    }

    #[test]
    fn enforces_identity_mismatch_duplicate_runtime_and_legacy_upgrade_required_rules() {
        let rt_wsl = "11111111-1111-4111-8111-111111111111";
        let rt_other = "22222222-2222-4222-8222-222222222222";

        let mut cfg = DesktopConfig::default();
        cfg.profiles.push(test_profile("p-existing", "Existing WSL", Some(rt_wsl)));
        let candidate = test_profile("p-dup", "Duplicate WSL", None);

        // 1. Legacy server lacking `scope-local` -> UpgradeRequired (never mixed into workspace).
        let legacy_http = HttpHubProbe {
            reachable: true,
            authenticated: true,
            runtime_id: Some(rt_other.into()),
            capabilities: vec!["runtime-id".into()],
            ..Default::default()
        };
        assert!(matches!(
            evaluate_identity_and_capability(&cfg, &candidate, &legacy_http, None, false),
            IdentityCheckOutcome::UpgradeRequired(_)
        ));

        // 2. Duplicate runtimeId -> blocked referencing existing profile!
        let dup_http = HttpHubProbe {
            reachable: true,
            authenticated: true,
            runtime_id: Some(rt_wsl.into()),
            capabilities: vec!["scope-local".into()],
            ..Default::default()
        };
        assert_eq!(
            evaluate_identity_and_capability(&cfg, &candidate, &dup_http, None, false),
            IdentityCheckOutcome::DuplicateRuntime {
                existing_profile_id: "p-existing".into(),
                existing_profile_name: "Existing WSL".into(),
                runtime_id: rt_wsl.into(),
            }
        );

        // 3. Bound profile observing different runtimeId -> IdentityMismatch until explicit rebind!
        let bound_prof = test_profile("p-existing", "Existing WSL", Some(rt_wsl));
        let changed_http = HttpHubProbe {
            reachable: true,
            authenticated: true,
            runtime_id: Some(rt_other.into()),
            capabilities: vec!["scope-local".into()],
            ..Default::default()
        };
        assert!(matches!(
            evaluate_identity_and_capability(&cfg, &bound_prof, &changed_http, None, false),
            IdentityCheckOutcome::IdentityMismatch { .. }
        ));
        // Explicit rebind (`allow_rebind = true`) allows rebinding to the non-duplicate runtimeId!
        assert_eq!(
            evaluate_identity_and_capability(&cfg, &bound_prof, &changed_http, None, true),
            IdentityCheckOutcome::Verified(rt_other.into())
        );

        // 4. Aggregated mode ALSO blocks bound profiles when observed runtimeId mismatches or disappears!
        assert!(check_aggregated_mode_bound_identity(&bound_prof, &changed_http, None).is_err());
        let missing_rt_http = HttpHubProbe {
            reachable: true,
            authenticated: true,
            runtime_id: None,
            capabilities: vec![],
            ..Default::default()
        };
        assert!(check_aggregated_mode_bound_identity(&bound_prof, &missing_rt_http, None).is_err());
        // Matching bound runtimeId or genuinely unbound legacy profile passes Aggregated check.
        assert!(check_aggregated_mode_bound_identity(&bound_prof, &dup_http, None).is_ok());
        assert!(check_aggregated_mode_bound_identity(&candidate, &missing_rt_http, None).is_ok());
    }

    #[test]
    fn prevents_detail_page_badge_count_from_overwriting_workspace_badge() {
        assert!(should_ignore_detail_badge_override(false, true));
        assert!(!should_ignore_detail_badge_override(true, true));
        assert!(!should_ignore_detail_badge_override(false, false));
    }

    #[test]
    fn classifies_elicitation_conflict_responses_gracefully() {
        let conflict =
            classify_elicitation_http_response(409, r#"{"error":{"code":"revision_conflict"}}"#)
                .unwrap();
        assert!(!conflict.ok && conflict.conflict && !conflict.unknown_outcome);

        let gone = classify_elicitation_http_response(404, "not found").unwrap();
        assert!(!gone.ok && gone.conflict);

        let ok = classify_elicitation_http_response(200, "{}").unwrap();
        assert!(ok.ok && !ok.conflict);

        assert!(classify_elicitation_http_response(500, "boom").is_err());
    }

    #[test]
    fn never_misclassifies_ssh_tunneled_remote_hub_as_local() {
        let local_mac = HubProfile {
            id: "local-default".into(),
            name: "本机 Hub".into(),
            url: "http://127.0.0.1:4318".into(),
            kind: HubProfileKind::LocalMac,
            wsl_distro: None,
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: false,
            runtime_id: None,
            include_in_workspace: false,
            wsl_keepalive_enabled: false,
            fallback_bridge_port: None,
            created_at: 1,
            updated_at: 1,
        };
        assert!(is_profile_local_hub(&local_mac));

        let tunneled_ssh = HubProfile {
            id: "hub-ssh".into(),
            name: "Ubuntu SSH".into(),
            url: "http://127.0.0.1:4318".into(),
            kind: HubProfileKind::RemoteSsh,
            wsl_distro: None,
            ssh_target: Some("dev@192.168.1.116".into()),
            ssh_remote_port: Some(4318),
            use_ssh_tunnel: true,
            runtime_id: None,
            include_in_workspace: false,
            wsl_keepalive_enabled: false,
            fallback_bridge_port: None,
            created_at: 1,
            updated_at: 1,
        };
        assert!(!is_profile_local_hub(&tunneled_ssh));
    }

    #[test]
    fn validates_migrate_device_and_mobile_export_inputs_strictly() {
        let valid_wsl = validate_migrate_device_input(&MigrateDeviceRuntimeInput {
            kind: "local_wsl".into(),
            wsl_distro: Some("Ubuntu-22.04".into()),
            ssh_target: None,
            port: None,
            use_tunnel: None,
            name: None,
            join_workspace: None,
            migrate_legacy_node: None,
            enable_mobile_export: None,
            allow_insecure_lan: None,
            ssh_forward: Some(SshForwardInput {
                ssh_target: "tsien@ubuntu".into(),
                remote_host: None,
                remote_port: None,
                local_port: None,
            }),
            enable_wsl_keepalive: Some(true),
            force_upgrade: None,
        })
        .unwrap();
        assert_eq!(valid_wsl.kind, HubProfileKind::LocalWsl);
        assert_eq!(valid_wsl.port, 4318);
        assert!(valid_wsl.bootstrap_options.migrate_legacy_node);
        assert!(valid_wsl.bootstrap_options.enable_mobile_export);
        assert!(!valid_wsl.bootstrap_options.allow_insecure_lan);
        assert!(valid_wsl.enable_wsl_keepalive);
        assert_eq!(
            valid_wsl.bootstrap_options.ssh_forward.unwrap().local_port,
            14318
        );

        let valid_ssh = validate_migrate_device_input(&MigrateDeviceRuntimeInput {
            kind: "remote_ssh".into(),
            wsl_distro: None,
            ssh_target: Some("dev@192.168.1.116".into()),
            port: Some(4320),
            use_tunnel: Some(true),
            name: Some("Ubuntu Prod".into()),
            join_workspace: Some(true),
            migrate_legacy_node: Some(true),
            enable_mobile_export: Some(false),
            allow_insecure_lan: Some(false),
            ssh_forward: None,
            enable_wsl_keepalive: Some(true),
            force_upgrade: Some(true),
        })
        .unwrap();
        assert_eq!(valid_ssh.kind, HubProfileKind::RemoteSsh);
        assert_eq!(valid_ssh.bootstrap_options.host, "127.0.0.1");
        assert_eq!(valid_ssh.port, 4320);
        assert!(!valid_ssh.enable_wsl_keepalive);
        assert!(valid_ssh.bootstrap_options.force_upgrade);

        // Rejects invalid kind, port 0, option injection, missing distro/target.
        assert!(validate_migrate_device_input(&MigrateDeviceRuntimeInput {
            kind: "manual_url".into(),
            wsl_distro: None,
            ssh_target: None,
            port: None,
            use_tunnel: None,
            name: None,
            join_workspace: None,
            migrate_legacy_node: None,
            enable_mobile_export: None,
            allow_insecure_lan: None,
            ssh_forward: None,
            enable_wsl_keepalive: None,
            force_upgrade: None,
        })
        .is_err());

        assert!(validate_migrate_device_input(&MigrateDeviceRuntimeInput {
            kind: "local_wsl".into(),
            wsl_distro: Some("Ubuntu;rm -rf /".into()),
            ssh_target: None,
            port: Some(4318),
            use_tunnel: None,
            name: None,
            join_workspace: None,
            migrate_legacy_node: None,
            enable_mobile_export: None,
            allow_insecure_lan: None,
            ssh_forward: None,
            enable_wsl_keepalive: None,
            force_upgrade: None,
        })
        .is_err());

        assert!(validate_migrate_device_input(&MigrateDeviceRuntimeInput {
            kind: "remote_ssh".into(),
            wsl_distro: None,
            ssh_target: Some("-oProxyCommand=evil".into()),
            port: Some(4318),
            use_tunnel: None,
            name: None,
            join_workspace: None,
            migrate_legacy_node: None,
            enable_mobile_export: None,
            allow_insecure_lan: None,
            ssh_forward: None,
            enable_wsl_keepalive: None,
            force_upgrade: None,
        })
        .is_err());

        assert!(validate_migrate_device_input(&MigrateDeviceRuntimeInput {
            kind: "local_wsl".into(),
            wsl_distro: Some("Ubuntu".into()),
            ssh_target: None,
            port: Some(0),
            use_tunnel: None,
            name: None,
            join_workspace: None,
            migrate_legacy_node: None,
            enable_mobile_export: None,
            allow_insecure_lan: None,
            ssh_forward: None,
            enable_wsl_keepalive: None,
            force_upgrade: None,
        })
        .is_err());

        // Mobile export validation
        assert!(validate_set_mobile_export_input(&SetMobileExportInput {
            profile_id: "   ".into(),
            enabled: false,
            hub_url: None,
            node_id: None,
            token: None,
            allow_insecure_lan: None,
            ssh_forward: None,
        })
        .is_err());

        assert!(validate_set_mobile_export_input(&SetMobileExportInput {
            profile_id: "hub-wsl".into(),
            enabled: false,
            hub_url: None,
            node_id: None,
            token: None,
            allow_insecure_lan: None,
            ssh_forward: None,
        })
        .is_ok());

        // Enable with existing node_client.json (no creds passed) succeeds.
        assert!(validate_set_mobile_export_input(&SetMobileExportInput {
            profile_id: "hub-wsl".into(),
            enabled: true,
            hub_url: None,
            node_id: None,
            token: None,
            allow_insecure_lan: None,
            ssh_forward: None,
        })
        .is_ok());

        // Non-loopback HTTP requires explicit allowInsecureLan opt-in.
        assert!(validate_set_mobile_export_input(&SetMobileExportInput {
            profile_id: "hub-wsl".into(),
            enabled: true,
            hub_url: Some("http://192.168.1.116:4318".into()),
            node_id: Some("wsl".into()),
            token: Some("mgsn_validtok".into()),
            allow_insecure_lan: Some(false),
            ssh_forward: None,
        })
        .is_err());
        assert!(validate_set_mobile_export_input(&SetMobileExportInput {
            profile_id: "hub-wsl".into(),
            enabled: true,
            hub_url: Some("http://192.168.1.116:4318".into()),
            node_id: Some("wsl".into()),
            token: Some("mgsn_validtok".into()),
            allow_insecure_lan: Some(true),
            ssh_forward: None,
        })
        .is_ok());
    }

    #[test]
    fn single_app_navigate_payload_and_pending_navigation_contract() {
        let ws_nav = NavigatePayload::workspace(
            "hub-wsl".into(),
            Some("11111111-1111-4111-8111-111111111111".into()),
            4,
            BridgeRouteMode::Local,
            "http://127.0.0.1:43180/p/hub-wsl".into(),
            Some("demo".into()),
            Some("task-abc123".into()),
        );
        let json = serde_json::to_value(&ws_nav).unwrap();
        assert_eq!(json["view"], "workspace");
        assert_eq!(json["settingsSection"], serde_json::Value::Null);
        assert_eq!(json["profileId"], "hub-wsl");
        assert_eq!(json["runtimeId"], "11111111-1111-4111-8111-111111111111");
        assert_eq!(json["generation"], 4);
        assert_eq!(json["mode"], "local");
        assert_eq!(json["apiBaseUrl"], "http://127.0.0.1:43180/p/hub-wsl");
        assert_eq!(json["project"], "demo");
        assert_eq!(json["task"], "task-abc123");

        let launcher_nav = NavigatePayload::settings_connections();
        let launcher_json = serde_json::to_value(&launcher_nav).unwrap();
        assert_eq!(launcher_json["view"], "settings");
        assert_eq!(launcher_json["settingsSection"], "connections");

        let inbox_nav = NavigatePayload::inbox();
        let inbox_json = serde_json::to_value(&inbox_nav).unwrap();
        assert_eq!(inbox_json["view"], "inbox");

        let new_task_nav = NavigatePayload::new_task();
        let new_task_json = serde_json::to_value(&new_task_nav).unwrap();
        assert_eq!(new_task_json["view"], "new-task");
        assert_eq!(new_task_json["settingsSection"], serde_json::Value::Null);
        assert_eq!(new_task_json["project"], serde_json::Value::Null);
        assert_eq!(new_task_json["task"], serde_json::Value::Null);

        // Route query parsing for `desktop_open_workspace`.
        assert_eq!(
            parse_project_and_task_from_route(Some("/?project=demo&task=task-abc123")),
            (Some("demo".into()), Some("task-abc123".into()))
        );
        assert_eq!(parse_project_and_task_from_route(Some("/")), (None, None));
        assert_eq!(parse_project_and_task_from_route(None), (None, None));

        // One-shot pending navigation consumption + main_ui_mounted transition.
        let pending = Mutex::new(Some(ws_nav.clone()));
        let mounted = AtomicBool::new(false);
        assert_eq!(take_pending_navigation_from(&pending, &mounted, false), Some(ws_nav.clone()));
        assert!(!mounted.load(Ordering::Relaxed));
        assert_eq!(take_pending_navigation_from(&pending, &mounted, true), None);
        assert!(mounted.load(Ordering::Relaxed));

        *pending.lock().unwrap() = Some(launcher_nav.clone());
        assert_eq!(take_pending_navigation_from(&pending, &mounted, true), Some(launcher_nav));
        assert_eq!(take_pending_navigation_from(&pending, &mounted, true), None);

        // Cold-start global shortcut queues `{ view: "new-task" }` and delivers it once on mount.
        let cold_pending = Mutex::new(Some(new_task_nav.clone()));
        let cold_mounted = AtomicBool::new(false);
        assert_eq!(
            take_pending_navigation_from(&cold_pending, &cold_mounted, true),
            Some(new_task_nav)
        );
        assert!(cold_mounted.load(Ordering::Relaxed));
        assert_eq!(take_pending_navigation_from(&cold_pending, &cold_mounted, true), None);
    }

    #[tokio::test]
    async fn ensure_profile_bridge_verifies_identity_registers_path_routes_and_handles_legacy_mode() {
        use crate::bridge::{start_local_bridge, BridgeRoutingStrategy};
        use crate::provisioner::SshTunnelManager;
        use crate::registry::ConnectionRegistry;
        use axum::{routing::get, Json, Router};
        use std::sync::Arc;
        use tokio::net::TcpListener;

        let rt_modern = "11111111-1111-4111-8111-111111111111";
        let rt_other = "22222222-2222-4222-8222-222222222222";

        // 1. Spawn modern mock Hub with `scope-local` capability.
        let modern_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let modern_port = modern_listener.local_addr().unwrap().port();
        let modern_app = Router::new()
            .route(
                "/api/auth/status",
                get(|| async {
                    Json(serde_json::json!({
                        "required": false,
                        "authenticated": true
                    }))
                }),
            )
            .route(
                "/api/health",
                get(move || async move {
                    Json(serde_json::json!({
                        "ok": true,
                        "version": "7.5.0",
                        "runtimeId": rt_modern,
                        "capabilities": ["runtime-id", "scope-local"],
                        "authRequired": false
                    }))
                }),
            )
            .route(
                "/api/hub/state",
                get(|axum::extract::OriginalUri(uri): axum::extract::OriginalUri| async move {
                    uri.path_and_query()
                        .map(|q| q.as_str().to_string())
                        .unwrap_or_default()
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(modern_listener, modern_app).await;
        });

        // 2. Spawn legacy mock Hub WITHOUT `scope-local` capability.
        let legacy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let legacy_port = legacy_listener.local_addr().unwrap().port();
        let legacy_app = Router::new()
            .route(
                "/api/auth/status",
                get(|| async {
                    Json(serde_json::json!({
                        "required": false,
                        "authenticated": true
                    }))
                }),
            )
            .route(
                "/api/health",
                get(|| async {
                    Json(serde_json::json!({
                        "ok": true,
                        "version": "6.0.0",
                        "authRequired": false
                    }))
                }),
            )
            .route(
                "/api/hub/state",
                get(|axum::extract::OriginalUri(uri): axum::extract::OriginalUri| async move {
                    uri.path_and_query()
                        .map(|q| q.as_str().to_string())
                        .unwrap_or_default()
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(legacy_listener, legacy_app).await;
        });

        let started_bridge = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let tmp_dir =
            std::env::temp_dir().join(format!("mgs-ensure-bridge-{}", uuid::Uuid::new_v4()));

        let mut cfg = DesktopConfig::default();
        cfg.profiles.push(HubProfile {
            id: "hub-modern".into(),
            name: "Modern Hub".into(),
            url: format!("http://127.0.0.1:{modern_port}"),
            kind: HubProfileKind::ManualUrl,
            wsl_distro: None,
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: false,
            runtime_id: None,
            include_in_workspace: true,
            wsl_keepalive_enabled: false,
            fallback_bridge_port: None,
            created_at: 1,
            updated_at: 1,
        });
        cfg.profiles.push(HubProfile {
            id: "hub-legacy".into(),
            name: "Legacy Hub".into(),
            url: format!("http://127.0.0.1:{legacy_port}"),
            kind: HubProfileKind::ManualUrl,
            wsl_distro: None,
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: false,
            runtime_id: None,
            include_in_workspace: false,
            wsl_keepalive_enabled: false,
            fallback_bridge_port: None,
            created_at: 1,
            updated_at: 1,
        });
        cfg.profiles.push(HubProfile {
            id: "hub-mismatch".into(),
            name: "Mismatch Hub".into(),
            url: format!("http://127.0.0.1:{modern_port}"),
            kind: HubProfileKind::ManualUrl,
            wsl_distro: None,
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: false,
            runtime_id: Some(rt_other.into()),
            include_in_workspace: false,
            wsl_keepalive_enabled: false,
            fallback_bridge_port: None,
            created_at: 1,
            updated_at: 1,
        });

        let app_state = DesktopAppState {
            config_dir: tmp_dir.clone(),
            config: Mutex::new(cfg),
            bridge: started_bridge.state.clone(),
            bridge_port: started_bridge.port,
            registry: Arc::new(ConnectionRegistry::default()),
            ssh_tunnel: Arc::new(SshTunnelManager::default()),
            feishu_manager: crate::feishu_daemon::DesktopFeishuManager::default(),
            pending_deeplink: Mutex::new(None),
            pending_navigation: Mutex::new(None),
            pending_overview_notice: Mutex::new(None),
            oob_state: Mutex::new(OobStateSnapshot::ready()),
            main_ui_mounted: AtomicBool::new(false),
            main_fullscreen: AtomicBool::new(false),
        };

        // Ensure Local bridge for modern Hub: verifies capability, binds runtimeId, registers `/p/hub-modern`.
        let ensured = ensure_profile_bridge_route_inner(
            &app_state,
            "hub-modern",
            BridgeRouteMode::Local,
            None,
        )
        .await
        .unwrap();
        assert_eq!(ensured.profile_id, "hub-modern");
        assert_eq!(ensured.runtime_id.as_deref(), Some(rt_modern));
        assert_eq!(ensured.generation, 1);
        assert_eq!(ensured.mode, "local");
        assert_eq!(ensured.status, ConnectionStatus::Online);
        assert_eq!(
            ensured.api_base_url,
            format!("http://127.0.0.1:{}/p/hub-modern", started_bridge.port)
        );

        // Verify HubProfileView & WorkspaceSourceSnapshot both expose path-based apiBaseUrl + aggregatedApiBaseUrl.
        let views = build_profile_views(&app_state);
        let modern_view = views.iter().find(|v| v.id == "hub-modern").unwrap();
        assert_eq!(modern_view.api_base_url, ensured.api_base_url);
        assert_eq!(
            modern_view.aggregated_api_base_url,
            format!("http://127.0.0.1:{}/agg/hub-modern", started_bridge.port)
        );
        let snap = build_workspace_snapshot(&app_state);
        let modern_src = snap
            .sources
            .iter()
            .find(|s| s.profile_id == "hub-modern")
            .unwrap();
        assert_eq!(modern_src.api_base_url, ensured.api_base_url);
        assert_eq!(
            modern_src.aggregated_api_base_url,
            format!("http://127.0.0.1:{}/agg/hub-modern", started_bridge.port)
        );

        // Verify live path-routed proxy request works through ensured `apiBaseUrl` and forces `scope=local`.
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let resp = client
            .get(format!("{}/api/hub/state?scope=all", ensured.api_base_url))
            .header("Origin", "tauri://localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        assert_eq!(resp.text().await.unwrap(), "/api/hub/state?scope=local");

        // Legacy server without `scope-local` is strictly rejected (no legacy aggregated fallback).
        assert!(ensure_profile_bridge_route_inner(
            &app_state,
            "hub-legacy",
            BridgeRouteMode::Local,
            None,
        )
        .await
        .is_err());
        assert!(ensure_profile_bridge_route_inner(
            &app_state,
            "hub-legacy",
            BridgeRouteMode::Aggregated,
            None,
        )
        .await
        .is_err());

        // Bound profile with mismatched runtimeId is strictly rejected!
        // Reset hub-modern's runtime_id binding out of the way so duplicate-runtime doesn't mask mismatch.
        {
            let mut cfg_mut = app_state.config.lock().unwrap();
            cfg_mut.profiles[0].runtime_id = None;
        }
        assert!(ensure_profile_bridge_route_inner(
            &app_state,
            "hub-mismatch",
            BridgeRouteMode::Local,
            None,
        )
        .await
        .is_err());
        assert_eq!(
            app_state.registry.get_meta("hub-mismatch").unwrap().status,
            ConnectionStatus::IdentityMismatch
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[tokio::test]
    async fn snapshot_and_profile_views_run_cleanly_in_spawn_blocking_with_cached_keychain() {
        use crate::bridge::{start_local_bridge, BridgeRoutingStrategy};
        use crate::registry::ConnectionRegistry;
        use std::sync::Arc;

        let started_bridge = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let tmp_dir =
            std::env::temp_dir().join(format!("mgs-cmd-snap-{}", uuid::Uuid::new_v4()));
        let pid = format!("snap-prof-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);

        let mut cfg = DesktopConfig::default();
        cfg.profiles.push(test_profile(&pid, "Unjoined Profile", None));
        let registry = Arc::new(ConnectionRegistry::default());
        let bridge = started_bridge.state.clone();

        // Pre-seed cache with None (no OS keyring prompt) so spawn_blocking snapshot runs lock-free.
        crate::keychain::delete_hub_password_for_test(&tmp_dir, &pid).unwrap();
        let snap1 = {
            let config_dir = tmp_dir.clone();
            let reg = registry.clone();
            let br = bridge.clone();
            let c = cfg.clone();
            tauri::async_runtime::spawn_blocking(move || {
                build_workspace_snapshot_from(&config_dir, &reg, &br, c)
            })
            .await
            .unwrap()
        };
        assert_eq!(snap1.unjoined_profiles.len(), 1);
        assert!(!snap1.unjoined_profiles[0].has_password);

        // Store password -> cached immediately -> spawn_blocking profile view reflects has_password == true.
        crate::keychain::store_hub_password_for_test(&tmp_dir, &pid, "top-secret").unwrap();
        let view = {
            let config_dir = tmp_dir.clone();
            let reg = registry.clone();
            let br = bridge.clone();
            let c = cfg.clone();
            tauri::async_runtime::spawn_blocking(move || {
                build_profile_view_from(&config_dir, &reg, &br, &c, &c.profiles[0])
            })
            .await
            .unwrap()
        };
        assert!(view.has_password);

        // Delete password -> cached None -> snapshot reflects has_password == false.
        crate::keychain::delete_hub_password_for_test(&tmp_dir, &pid).unwrap();
        let snap2 = {
            let config_dir = tmp_dir.clone();
            let reg = registry.clone();
            let br = bridge.clone();
            let c = cfg.clone();
            tauri::async_runtime::spawn_blocking(move || {
                build_workspace_snapshot_from(&config_dir, &reg, &br, c)
            })
            .await
            .unwrap()
        };
        assert!(!snap2.unjoined_profiles[0].has_password);
        let snap2_json = serde_json::to_value(&snap2).unwrap();
        assert!(snap2_json["mergedTasks"].is_array());
        assert!(snap2_json["mergedAttention"].is_array());
        assert!(snap2_json["mergedRunning"].is_array());
        assert!(snap2_json["mergedElicitations"].is_array());
        assert!(snap2_json["badgeCount"].is_number());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[tokio::test]
    async fn workspace_snapshot_exposes_camel_case_tasks_and_merged_tasks_for_online_sources() {
        use crate::bridge::{start_local_bridge, BridgeRoutingStrategy};
        use crate::registry::{
            parse_source_snapshot_payload, ConnectionRegistry, SourceOnlineUpdate,
        };
        use std::collections::HashMap;
        use std::sync::Arc;

        let started_bridge = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let tmp_dir =
            std::env::temp_dir().join(format!("mgs-cmd-tasks-{}", uuid::Uuid::new_v4()));
        let rt_id = "11111111-1111-4111-8111-111111111111";

        let mut cfg = DesktopConfig::default();
        let mut p = test_profile("hub-wsl", "WSL", Some(rt_id));
        p.include_in_workspace = true;
        cfg.profiles.push(p);

        let registry = Arc::new(ConnectionRegistry::default());
        let (gen, _stop, _refresh) =
            registry.begin_profile_watcher("hub-wsl", Some(rt_id.to_string()));
        let state_json = serde_json::json!({
            "scope": "local",
            "runtimeId": rt_id,
            "generalWorkspace": {
                "id": "__general__",
                "name": "通用对话",
                "openCount": 1,
                "openTasks": [
                    { "id": "task-g1", "title": "General Q", "status": "open", "derivedStatus": "idle", "updatedAt": 1000 }
                ]
            },
            "projects": [
                {
                    "id": "demo",
                    "name": "Demo",
                    "root": "/home/me/demo",
                    "nodeId": "local",
                    "openCount": 1,
                    "openTasks": [
                        { "id": "task-p1", "title": "Project task", "status": "open", "derivedStatus": "idle", "updatedAt": 2000 }
                    ]
                }
            ]
        });
        let (projects, inbox, tasks, elicitations, mobile_export_status) =
            parse_source_snapshot_payload("hub-wsl", "WSL", rt_id, gen, &state_json, None, None);
        assert!(registry.apply_online_snapshot(
            "hub-wsl",
            gen,
            SourceOnlineUpdate {
                runtime_id: rt_id.into(),
                effective_url: "http://127.0.0.1:4318".into(),
                hub_version: Some("7.2.0".into()),
                capabilities: vec!["scope-local".into()],
                pid: Some(123),
                projects,
                inbox,
                tasks,
                elicitations,
                mobile_export_status,
                keepalive_status: Default::default(),
                node_runtime_aliases: HashMap::new(),
                seen_at: 3000,
            },
        ));

        let snap = build_workspace_snapshot_from(&tmp_dir, &registry, &started_bridge.state, cfg);
        assert_eq!(snap.sources.len(), 1);
        assert_eq!(snap.sources[0].tasks.len(), 2);
        assert_eq!(snap.merged_tasks.len(), 2);
        assert_eq!(snap.merged_tasks[0].task_id, "task-p1");
        assert_eq!(snap.merged_tasks[1].task_id, "task-g1");
        assert!(snap.merged_tasks[1].is_general);
        assert_eq!(snap.merged_tasks[1].project_id, "__general__");

        let json = serde_json::to_value(&snap).unwrap();
        assert_eq!(json["mergedTasks"].as_array().unwrap().len(), 2);
        assert_eq!(json["sources"][0]["tasks"].as_array().unwrap().len(), 2);
        assert_eq!(json["mergedTasks"][0]["taskId"], "task-p1");
        assert_eq!(json["mergedTasks"][1]["isGeneral"], true);
        assert_eq!(json["mergedTasks"][1]["projectId"], "__general__");

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn initial_oob_state_tracks_empty_vs_configured_profiles() {
        let empty_cfg = DesktopConfig::default();
        let oob_empty = initial_oob_state_for_config(&empty_cfg);
        assert_eq!(oob_empty.state, "bootstrapping");
        assert!(oob_empty.message.is_some());

        let mut cfg_with_unjoined = DesktopConfig::default();
        upsert_profile_with_meta(
            &mut cfg_with_unjoined,
            Some("hub-legacy".into()),
            "Legacy Server".into(),
            "http://192.168.1.5:4318".into(),
            false,
            ProfileMetadataPatch {
                include_in_workspace: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        let oob_configured = initial_oob_state_for_config(&cfg_with_unjoined);
        assert_eq!(oob_configured.state, "ready");
        assert_eq!(oob_configured.message, None);
    }
}
