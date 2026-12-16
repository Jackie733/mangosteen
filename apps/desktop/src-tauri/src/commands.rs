use crate::bridge::BridgeTarget;
use crate::capture::{capture_region_screenshot, ScreenshotResult};
use crate::deeplink::DeepLinkTarget;
use crate::editors::{
    detect_installed_editors, detect_wsl_distros, launch_in_editor, launch_in_file_manager,
    launch_in_terminal, EditorEnvironmentInfo, OpenInEditorRequest,
};
use crate::keychain::{delete_hub_password, has_hub_password, load_hub_password, store_hub_password};
use crate::profiles::{
    delete_profile, normalize_hub_url, save_config, upsert_profile, upsert_profile_with_meta,
    HubProfile, HubProfileKind, ProfileMetadataPatch,
};
use crate::provisioner::{
    check_desktop_update, detect_environment, is_loopback_hub_url, provision_local_mac_hub,
    provision_local_node, provision_ssh_hub, provision_ssh_node, provision_wsl_hub,
    provision_wsl_node, validate_ssh_target, validate_wsl_distro_name, wait_for_hub_reachable,
    DesktopEnvironmentInfo, DesktopUpdateCheckResult, ProvisionResult,
};
use crate::tray::{refresh_tray_menu, show_main_window, update_tray_badge};
use crate::windows::{
    hide_quickbar, hide_tray_popover, register_quickbar_shortcut, show_quickbar, toggle_quickbar,
};
use crate::{launcher_manage_url, DesktopAppState};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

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
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub bridge_url: String,
    pub active_profile_id: Option<String>,
    pub active_profile_name: Option<String>,
    pub active_hub_url: Option<String>,
    pub active_profile_kind: Option<HubProfileKind>,
    pub active_profile_uses_ssh_tunnel: bool,
    pub active_profile_is_local: bool,
    pub close_to_tray: bool,
    pub preferred_editor: Option<String>,
    pub quick_bar_shortcut: String,
}

pub fn is_profile_local_hub(profile: &HubProfile) -> bool {
    profile.kind != HubProfileKind::RemoteSsh
        && !profile.use_ssh_tunnel
        && is_loopback_hub_url(&profile.url)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubProbeResult {
    pub reachable: bool,
    pub authenticated: bool,
    pub auth_required: bool,
    pub hub_version: Option<String>,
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickProjectOption {
    pub id: String,
    pub name: String,
    pub root: String,
    pub node_id: String,
    pub node_name: Option<String>,
    pub online: bool,
    pub is_general: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickProjectsResponse {
    pub connected: bool,
    pub hub_name: Option<String>,
    pub active_project_id: Option<String>,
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
    pub task_id: String,
    pub project_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraySnapshot {
    pub connected: bool,
    pub hub_name: Option<String>,
    pub hub_url: Option<String>,
    pub tasks: Vec<Value>,
    pub elicitations: Vec<Value>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerElicitationInput {
    pub run_id: String,
    pub elicitation_id: String,
    pub project_id: Option<String>,
    pub action: String,
    pub content: Option<Value>,
}

fn build_profile_views(state: &DesktopAppState) -> Vec<HubProfileView> {
    let cfg = state.config.lock().unwrap();
    cfg.profiles
        .iter()
        .map(|p| HubProfileView {
            id: p.id.clone(),
            name: p.name.clone(),
            url: p.url.clone(),
            kind: p.kind.clone(),
            wsl_distro: p.wsl_distro.clone(),
            ssh_target: p.ssh_target.clone(),
            ssh_remote_port: p.ssh_remote_port,
            use_ssh_tunnel: p.use_ssh_tunnel,
            has_password: has_hub_password(&state.config_dir, &p.id),
            is_active: cfg.active_profile_id.as_deref() == Some(p.id.as_str()),
            created_at: p.created_at,
            updated_at: p.updated_at,
        })
        .collect()
}

pub async fn resolve_effective_profile_url(
    state: &DesktopAppState,
    profile: &HubProfile,
) -> Result<String, String> {
    if profile.kind == HubProfileKind::RemoteSsh && profile.use_ssh_tunnel {
        let Some(ssh_target) = profile.ssh_target.clone() else {
            return Err("该 SSH 隧道配置缺少 SSH 主机信息".to_string());
        };
        let remote_port = profile.ssh_remote_port.unwrap_or(4318);
        let tunnel_mgr = state.ssh_tunnel.clone();
        let profile_id = profile.id.clone();
        // Always delegate to ensure_tunnel() so changes in ssh_target or remote_port
        // tear down stale listeners instead of reusing by profile_id alone.
        return tauri::async_runtime::spawn_blocking(move || {
            tunnel_mgr.ensure_tunnel(&profile_id, &ssh_target, remote_port)
        })
        .await
        .map_err(|e| format!("SSH 隧道任务异常: {e}"))?;
    }
    state.ssh_tunnel.stop_active();
    Ok(profile.url.clone())
}

pub async fn sync_bridge_to_active_profile(
    app: &AppHandle,
    state: &DesktopAppState,
) -> Result<Option<HubProfile>, String> {
    let active = {
        let cfg = state.config.lock().unwrap();
        cfg.active_profile_id
            .as_deref()
            .and_then(|id| cfg.profiles.iter().find(|p| p.id == id))
            .cloned()
    };

    let target_res: Result<Option<BridgeTarget>, String> = if let Some(p) = active.as_ref() {
        match resolve_effective_profile_url(state, p).await {
            Ok(effective_url) => Ok(Some(BridgeTarget {
                profile_id: p.id.clone(),
                profile_name: p.name.clone(),
                base_url: effective_url,
                bearer_token: load_hub_password(&state.config_dir, &p.id),
            })),
            Err(err) => {
                // Fail closed: disconnect the bridge completely so bearer credentials
                // and requests can never leak to an unrelated local loopback listener.
                state.bridge.set_target(None).await;
                state.bump_watcher_generation();
                let cfg_clone = state.config.lock().unwrap().clone();
                refresh_tray_menu(app, &cfg_clone);
                return Err(err);
            }
        }
    } else {
        state.ssh_tunnel.stop_active();
        Ok(None)
    };

    let target = target_res?;
    state.bridge.set_target(target).await;
    state.bump_watcher_generation();
    let cfg_clone = state.config.lock().unwrap().clone();
    refresh_tray_menu(app, &cfg_clone);
    Ok(active)
}

fn is_bundled_tauri_url(url: &Url) -> bool {
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        _ => false,
    }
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

fn require_trusted_desktop_origin(
    window: &WebviewWindow,
    state: &DesktopAppState,
) -> Result<(), String> {
    let url = window
        .url()
        .map_err(|_| "无法验证当前窗口来源".to_string())?;
    if is_bundled_tauri_url(&url) || same_url_origin(url.as_str(), &state.bridge_url) {
        return Ok(());
    }
    Err("安全限制：仅 Mangosteen 桌面端受信任页面可调用此命令".to_string())
}

fn same_url_origin(a: &str, b: &str) -> bool {
    let (Ok(ua), Ok(ub)) = (Url::parse(a), Url::parse(b)) else {
        return false;
    };
    ua.scheme().eq_ignore_ascii_case(ub.scheme())
        && ua.host_str().map(str::to_ascii_lowercase) == ub.host_str().map(str::to_ascii_lowercase)
        && ua.port_or_known_default() == ub.port_or_known_default()
}

fn apply_hub_auth(
    mut req: reqwest::RequestBuilder,
    target: &BridgeTarget,
) -> reqwest::RequestBuilder {
    if let Ok(parsed) = Url::parse(&target.base_url) {
        if let Some(host) = parsed.host_str() {
            let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
            req = req.header("Origin", format!("{}://{}{}", parsed.scheme(), host, port_part));
        }
    }
    if let Some(token) = target.bearer_token.as_deref().filter(|t| !t.is_empty()) {
        req = req.header("Authorization", format!("Bearer {token}"));
    }
    req
}

#[tauri::command]
pub fn desktop_get_info(state: State<'_, DesktopAppState>) -> DesktopInfo {
    let cfg = state.config.lock().unwrap();
    let active = cfg
        .active_profile_id
        .as_deref()
        .and_then(|id| cfg.profiles.iter().find(|p| p.id == id));
    DesktopInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        bridge_url: state.bridge_url.clone(),
        active_profile_id: active.map(|p| p.id.clone()),
        active_profile_name: active.map(|p| p.name.clone()),
        active_hub_url: active.map(|p| p.url.clone()),
        active_profile_kind: active.map(|p| p.kind.clone()),
        active_profile_uses_ssh_tunnel: active.is_some_and(|p| p.use_ssh_tunnel),
        active_profile_is_local: active.is_some_and(is_profile_local_hub),
        close_to_tray: cfg.close_to_tray,
        preferred_editor: cfg.preferred_editor.clone(),
        quick_bar_shortcut: cfg.quick_bar_shortcut.clone(),
    }
}

#[tauri::command]
pub fn desktop_list_profiles(state: State<'_, DesktopAppState>) -> Vec<HubProfileView> {
    build_profile_views(&state)
}

#[tauri::command]
pub async fn desktop_save_profile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: SaveProfileInput,
) -> Result<Vec<HubProfileView>, String> {
    require_bundled_origin(&window)?;
    let activate = input.activate.unwrap_or(true);
    let (saved, origin_changed) = {
        let mut cfg = state.config.lock().unwrap();
        let previous_url = input
            .id
            .as_deref()
            .and_then(|id| cfg.profiles.iter().find(|p| p.id == id))
            .map(|p| p.url.clone());
        let profile = upsert_profile(&mut cfg, input.id, input.name, input.url, activate)?;
        let changed = previous_url
            .as_deref()
            .is_some_and(|old| !same_url_origin(old, &profile.url));
        save_config(&state.config_dir, &cfg)?;
        (profile, changed)
    };

    if input.clear_password == Some(true) {
        delete_hub_password(&state.config_dir, &saved.id)?;
    } else if let Some(password) = input.password.filter(|p| !p.trim().is_empty()) {
        store_hub_password(&state.config_dir, &saved.id, &password)?;
    } else if origin_changed {
        // Never carry a stored password over to a different Hub host/port.
        delete_hub_password(&state.config_dir, &saved.id)?;
    }

    sync_bridge_to_active_profile(&app, &state).await?;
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
    {
        let mut cfg = state.config.lock().unwrap();
        delete_profile(&mut cfg, &id)?;
        save_config(&state.config_dir, &cfg)?;
    }
    let _ = delete_hub_password(&state.config_dir, &id);
    let _ = sync_bridge_to_active_profile(&app, &state).await;
    Ok(build_profile_views(&state))
}

#[tauri::command]
pub async fn desktop_switch_profile(
    app: AppHandle,
    state: State<'_, DesktopAppState>,
    id: String,
    navigate: Option<bool>,
) -> Result<DesktopInfo, String> {
    let previous_active = {
        let mut cfg = state.config.lock().unwrap();
        if !cfg.profiles.iter().any(|p| p.id == id) {
            return Err("未找到目标 Hub 配置".to_string());
        }
        let prev = cfg.active_profile_id.clone();
        cfg.active_profile_id = Some(id);
        save_config(&state.config_dir, &cfg)?;
        prev
    };

    if let Err(err) = sync_bridge_to_active_profile(&app, &state).await {
        // Restore previous active profile id if tunnel/sync failed, keeping bridge disconnected on failure.
        if let Some(prev_id) = previous_active {
            let mut cfg = state.config.lock().unwrap();
            if cfg.profiles.iter().any(|p| p.id == prev_id) {
                cfg.active_profile_id = Some(prev_id);
                let _ = save_config(&state.config_dir, &cfg);
            }
        }
        return Err(err);
    }

    if navigate.unwrap_or(true) {
        if let Some(win) = app.get_webview_window("main") {
            if let Ok(url) = Url::parse(&format!("{}/", state.bridge_url)) {
                let _ = win.navigate(url);
            }
        }
    }

    Ok(desktop_get_info(state))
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
    let tunnel_profile = profile_id.as_deref().and_then(|pid| {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.id == pid && p.kind == HubProfileKind::RemoteSsh && p.use_ssh_tunnel)
            .cloned()
    });
    let base_url = if let Some(tp) = tunnel_profile {
        match resolve_effective_profile_url(&state, &tp).await {
            Ok(u) => u,
            Err(err) => {
                return Ok(HubProbeResult {
                    reachable: false,
                    authenticated: false,
                    auth_required: false,
                    hub_version: None,
                    error: Some(err),
                });
            }
        }
    } else {
        match normalize_hub_url(&url) {
            Ok(u) => u,
            Err(err) => {
                return Ok(HubProbeResult {
                    reachable: false,
                    authenticated: false,
                    auth_required: false,
                    hub_version: None,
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

    // Only reuse stored Keychain credentials when testing the SAME Hub origin.
    let bearer = explicit_bearer.or_else(|| {
        let pid = profile_id.as_deref()?;
        let stored_url = {
            let cfg = state.config.lock().unwrap();
            cfg.profiles.iter().find(|p| p.id == pid).map(|p| p.url.clone())
        }?;
        if !same_url_origin(&stored_url, &base_url) {
            return None;
        }
        load_hub_password(&state.config_dir, pid)
    });

    let mut client_builder = reqwest::Client::builder().timeout(Duration::from_secs(5));
    if is_loopback_hub_url(&base_url) {
        client_builder = client_builder.no_proxy();
    }
    let client = match client_builder.build() {
        Ok(c) => c,
        Err(e) => {
            return Ok(HubProbeResult {
                reachable: false,
                authenticated: false,
                auth_required: false,
                hub_version: None,
                error: Some(format!("创建网络客户端失败: {e}")),
            });
        }
    };

    let mut auth_req = client.get(format!("{base_url}/api/auth/status"));
    if let Some(ref tok) = bearer {
        auth_req = auth_req.header("Authorization", format!("Bearer {tok}"));
    }

    let auth_res = match auth_req.send().await {
        Ok(res) => res,
        Err(err) => {
            return Ok(HubProbeResult {
                reachable: false,
                authenticated: false,
                auth_required: false,
                hub_version: None,
                error: Some(format!("无法连接到 Hub：{err}")),
            });
        }
    };

    if !auth_res.status().is_success() {
        return Ok(HubProbeResult {
            reachable: false,
            authenticated: false,
            auth_required: false,
            hub_version: None,
            error: Some(format!("目标服务返回 HTTP {}", auth_res.status().as_u16())),
        });
    }

    let auth_json = auth_res.json::<Value>().await.unwrap_or_default();
    let required = auth_json.get("required").and_then(|v| v.as_bool()).unwrap_or(false);
    let authenticated = auth_json.get("authenticated").and_then(|v| v.as_bool()).unwrap_or(!required);

    if required && !authenticated {
        return Ok(HubProbeResult {
            reachable: true,
            authenticated: false,
            auth_required: true,
            hub_version: None,
            error: Some("该 Hub 开启了局域网访问密码，请输入正确密码".to_string()),
        });
    }

    let mut health_req = client.get(format!("{base_url}/api/health"));
    if let Some(ref tok) = bearer {
        health_req = health_req.header("Authorization", format!("Bearer {tok}"));
    }
    let hub_version = match health_req.send().await {
        Ok(res) if res.status().is_success() => res
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(ToString::to_string)),
        _ => None,
    };

    Ok(HubProbeResult {
        reachable: true,
        authenticated: true,
        auth_required: required,
        hub_version,
        error: None,
    })
}

#[tauri::command]
pub fn desktop_open_launcher(app: AppHandle) {
    hide_quickbar(&app);
    hide_tray_popover(&app);
    show_main_window(&app);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.navigate(launcher_manage_url());
    }
}

#[tauri::command]
pub fn desktop_open_workspace(
    app: AppHandle,
    state: State<'_, DesktopAppState>,
    route: Option<String>,
) -> Result<(), String> {
    let suffix = route
        .as_deref()
        .filter(|r| r.starts_with('/'))
        .unwrap_or("/");
    let target = Url::parse(&format!("{}{}", state.bridge_url, suffix))
        .map_err(|e| format!("无效的工作台地址: {e}"))?;
    hide_quickbar(&app);
    hide_tray_popover(&app);
    show_main_window(&app);
    if let Some(win) = app.get_webview_window("main") {
        win.navigate(target).map_err(|e| format!("打开工作台失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_focus_task(
    app: AppHandle,
    state: State<'_, DesktopAppState>,
    project_id: Option<String>,
    task_id: Option<String>,
) -> Result<(), String> {
    hide_quickbar(&app);
    hide_tray_popover(&app);
    show_main_window(&app);

    let target = DeepLinkTarget {
        project: project_id.filter(|s| !s.trim().is_empty()),
        task: task_id.filter(|s| !s.trim().is_empty()),
    };

    let current_is_bridge = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .is_some_and(|u| u.as_str().starts_with(&state.bridge_url));

    if current_is_bridge {
        let _ = app.emit("desktop:navigate", &target);
    } else if let Some(win) = app.get_webview_window("main") {
        let route = target.to_relative_route();
        let url = Url::parse(&format!("{}{}", state.bridge_url, route))
            .map_err(|e| format!("构造任务地址失败: {e}"))?;
        let _ = win.navigate(url);
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_set_badge_count(app: AppHandle, count: u32) {
    update_tray_badge(&app, count);
}

#[tauri::command]
pub fn desktop_send_notification(app: AppHandle, title: String, body: Option<String>) {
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
pub fn desktop_open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = Url::parse(url.trim()).map_err(|_| "无效的链接地址".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("仅支持打开 http/https 外部链接".to_string());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| format!("打开外部链接失败: {e}"))
}

// ---------- M2: Local Editors, Terminal & WSL Mapping ----------

#[tauri::command]
pub fn desktop_list_editors(state: State<'_, DesktopAppState>) -> EditorEnvironmentInfo {
    let cfg = state.config.lock().unwrap();
    EditorEnvironmentInfo {
        editors: detect_installed_editors(),
        preferred_editor: cfg.preferred_editor.clone(),
        wsl_distros: detect_wsl_distros(),
        node_wsl_map: cfg.node_wsl_map.clone(),
    }
}

#[tauri::command]
pub fn desktop_set_preferred_editor(
    state: State<'_, DesktopAppState>,
    editor_id: Option<String>,
) -> Result<Option<String>, String> {
    let mut cfg = state.config.lock().unwrap();
    cfg.preferred_editor = editor_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    save_config(&state.config_dir, &cfg)?;
    Ok(cfg.preferred_editor.clone())
}

#[tauri::command]
pub fn desktop_set_node_wsl_distro(
    state: State<'_, DesktopAppState>,
    node_id: String,
    distro: Option<String>,
) -> Result<(), String> {
    let nid = node_id.trim().to_string();
    if nid.is_empty() {
        return Err("节点 ID 不能为空".to_string());
    }
    let mut cfg = state.config.lock().unwrap();
    match distro.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(d) => {
            cfg.node_wsl_map.insert(nid, d);
        }
        None => {
            cfg.node_wsl_map.remove(&nid);
        }
    }
    save_config(&state.config_dir, &cfg)
}

#[tauri::command]
pub fn desktop_open_in_editor(
    state: State<'_, DesktopAppState>,
    req: OpenInEditorRequest,
) -> Result<String, String> {
    let (preferred, wsl_map) = {
        let cfg = state.config.lock().unwrap();
        (cfg.preferred_editor.clone(), cfg.node_wsl_map.clone())
    };
    launch_in_editor(&req, preferred.as_deref(), &wsl_map)
}

#[tauri::command]
pub fn desktop_open_in_terminal(
    state: State<'_, DesktopAppState>,
    path: String,
    node_id: Option<String>,
    wsl_distro: Option<String>,
) -> Result<(), String> {
    let wsl_map = state.config.lock().unwrap().node_wsl_map.clone();
    launch_in_terminal(&path, node_id.as_deref(), wsl_distro.as_deref(), &wsl_map)
}

#[tauri::command]
pub fn desktop_reveal_in_file_manager(
    state: State<'_, DesktopAppState>,
    path: String,
    node_id: Option<String>,
    wsl_distro: Option<String>,
) -> Result<(), String> {
    let wsl_map = state.config.lock().unwrap().node_wsl_map.clone();
    launch_in_file_manager(&path, node_id.as_deref(), wsl_distro.as_deref(), &wsl_map)
}

// ---------- M2: Global Quick Command Bar & Tray Popover ----------

#[tauri::command]
pub fn desktop_toggle_quickbar(app: AppHandle) {
    toggle_quickbar(&app);
}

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
    state: State<'_, DesktopAppState>,
) -> Result<QuickProjectsResponse, String> {
    let Some(target) = state.bridge.get_target().await else {
        return Ok(QuickProjectsResponse {
            connected: false,
            hub_name: None,
            active_project_id: None,
            projects: Vec::new(),
            error: Some("尚未配置活动的 Hub 连接".to_string()),
        });
    };

    let url = format!("{}/api/hub/state", target.base_url.trim_end_matches('/'));
    let req = apply_hub_auth(state.bridge.client_for(&url).get(&url).timeout(Duration::from_secs(6)), &target);
    let res = match req.send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            return Ok(QuickProjectsResponse {
                connected: false,
                hub_name: Some(target.profile_name),
                active_project_id: None,
                projects: Vec::new(),
                error: Some(format!("Hub 返回 HTTP {}", r.status().as_u16())),
            });
        }
        Err(e) => {
            return Ok(QuickProjectsResponse {
                connected: false,
                hub_name: Some(target.profile_name),
                active_project_id: None,
                projects: Vec::new(),
                error: Some(format!("无法连接 Hub: {e}")),
            });
        }
    };

    let data = res.json::<Value>().await.unwrap_or_default();
    let mut node_names = std::collections::HashMap::<String, (String, bool)>::new();
    if let Some(nodes) = data.get("nodes").and_then(|v| v.as_array()) {
        for n in nodes {
            if let Some(id) = n.get("id").and_then(|v| v.as_str()) {
                let name = n.get("name").and_then(|v| v.as_str()).unwrap_or(id).to_string();
                let online = n.get("online").and_then(|v| v.as_bool()).unwrap_or(true);
                node_names.insert(id.to_string(), (name, online));
            }
        }
    }

    let mut projects = Vec::new();
    if let Some(gw) = data.get("generalWorkspace") {
        let gw_id = gw.get("id").and_then(|v| v.as_str()).unwrap_or("__general__").to_string();
        let gw_name = gw.get("name").and_then(|v| v.as_str()).unwrap_or("通用对话").to_string();
        let gw_root = gw.get("root").and_then(|v| v.as_str()).unwrap_or("").to_string();
        projects.push(QuickProjectOption {
            id: gw_id,
            name: gw_name,
            root: gw_root,
            node_id: "local".to_string(),
            node_name: Some("通用".to_string()),
            online: true,
            is_general: true,
        });
    }

    if let Some(items) = data.get("projects").and_then(|v| v.as_array()) {
        for p in items {
            let Some(id) = p.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let name = p.get("name").and_then(|v| v.as_str()).unwrap_or(id).to_string();
            let root = p.get("root").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let node_id = p.get("nodeId").and_then(|v| v.as_str()).unwrap_or("local").to_string();
            let (node_name, online) = node_names
                .get(&node_id)
                .map(|(n, o)| (Some(n.clone()), *o))
                .unwrap_or((None, true));
            projects.push(QuickProjectOption {
                id: id.to_string(),
                name,
                root,
                node_id,
                node_name,
                online,
                is_general: false,
            });
        }
    }

    let active_project_id = data
        .get("activeProjectId")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .or_else(|| projects.first().map(|p| p.id.clone()));

    Ok(QuickProjectsResponse {
        connected: true,
        hub_name: Some(target.profile_name),
        active_project_id,
        projects,
        error: None,
    })
}

#[tauri::command]
pub async fn desktop_quick_dispatch_task(
    app: AppHandle,
    state: State<'_, DesktopAppState>,
    input: QuickDispatchInput,
) -> Result<QuickDispatchResult, String> {
    let prompt = input.prompt.trim();
    if prompt.is_empty() && input.attachment.is_none() {
        return Err("请输入任务内容或粘贴图片".to_string());
    }
    let Some(target) = state.bridge.get_target().await else {
        return Err("尚未配置活动的 Hub 连接".to_string());
    };
    let base = target.base_url.trim_end_matches('/');

    let mut staged_attachment_ids: Vec<String> = Vec::new();
    if let Some(att) = input.attachment {
        let bytes = BASE64
            .decode(att.base64.trim())
            .map_err(|e| format!("解析粘贴图片失败: {e}"))?;
        let upload_url = match input.node_id.as_deref() {
            Some(nid) if !nid.is_empty() && nid != "local" => {
                format!("{base}/api/uploads?node={}", url::form_urlencoded::byte_serialize(nid.as_bytes()).collect::<String>())
            }
            _ => format!("{base}/api/uploads"),
        };
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(att.file_name)
            .mime_str(&att.mime_type)
            .map_err(|e| format!("构造上传附件失败: {e}"))?;
        let form = reqwest::multipart::Form::new().part("files", part);
        let up_res = apply_hub_auth(state.bridge.client_for(&upload_url).post(&upload_url).multipart(form), &target)
            .send()
            .await
            .map_err(|e| format!("上传图片附件失败: {e}"))?;
        if !up_res.status().is_success() {
            return Err(format!("上传图片附件返回 HTTP {}", up_res.status().as_u16()));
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

    let proj_q: String = url::form_urlencoded::byte_serialize(input.project_id.as_bytes()).collect();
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

    let res = apply_hub_auth(state.bridge.client_for(&create_url).post(&create_url).json(&payload), &target)
        .send()
        .await
        .map_err(|e| format!("派发任务失败: {e}"))?;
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

    hide_quickbar(&app);
    let _ = app
        .notification()
        .builder()
        .title("Mangosteen · 已异步派发任务")
        .body(&title)
        .show();

    if input.open_main_window.unwrap_or(false) && !task_id.is_empty() {
        let _ = desktop_focus_task(app, state, Some(input.project_id.clone()), Some(task_id.clone()));
    }

    Ok(QuickDispatchResult {
        task_id,
        project_id: input.project_id,
        title,
    })
}

#[tauri::command]
pub async fn desktop_tray_snapshot(
    state: State<'_, DesktopAppState>,
) -> Result<TraySnapshot, String> {
    let Some(target) = state.bridge.get_target().await else {
        return Ok(TraySnapshot {
            connected: false,
            hub_name: None,
            hub_url: None,
            tasks: Vec::new(),
            elicitations: Vec::new(),
            error: Some("尚未配置 Hub 连接".to_string()),
        });
    };

    let url = format!("{}/api/hub/attention", target.base_url.trim_end_matches('/'));
    let req = apply_hub_auth(state.bridge.client_for(&url).get(&url).timeout(Duration::from_secs(6)), &target);
    let res = match req.send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            return Ok(TraySnapshot {
                connected: false,
                hub_name: Some(target.profile_name),
                hub_url: Some(target.base_url),
                tasks: Vec::new(),
                elicitations: Vec::new(),
                error: Some(format!("Hub 返回 HTTP {}", r.status().as_u16())),
            });
        }
        Err(e) => {
            return Ok(TraySnapshot {
                connected: false,
                hub_name: Some(target.profile_name),
                hub_url: Some(target.base_url),
                tasks: Vec::new(),
                elicitations: Vec::new(),
                error: Some(format!("无法连接 Hub: {e}")),
            });
        }
    };

    let data = res.json::<Value>().await.unwrap_or_default();
    let tasks = data
        .get("tasks")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let elicitations = data
        .get("elicitations")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    Ok(TraySnapshot {
        connected: true,
        hub_name: Some(target.profile_name),
        hub_url: Some(target.base_url),
        tasks,
        elicitations,
        error: None,
    })
}

#[tauri::command]
pub async fn desktop_tray_answer_elicitation(
    state: State<'_, DesktopAppState>,
    input: AnswerElicitationInput,
) -> Result<(), String> {
    let Some(target) = state.bridge.get_target().await else {
        return Err("尚未配置活动的 Hub 连接".to_string());
    };
    let base = target.base_url.trim_end_matches('/');
    let run_id: String = url::form_urlencoded::byte_serialize(input.run_id.as_bytes()).collect();
    let elicit_id: String = url::form_urlencoded::byte_serialize(input.elicitation_id.as_bytes()).collect();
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
    let res = apply_hub_auth(state.bridge.client_for(&url).post(&url).json(&payload), &target)
        .send()
        .await
        .map_err(|e| format!("提交确认失败: {e}"))?;
    if !res.status().is_success() {
        let msg = res.text().await.unwrap_or_default();
        return Err(format!("提交确认失败：{msg}"));
    }
    Ok(())
}

// ---------- M2: Native Dialog, Clipboard & Screenshot ----------

#[tauri::command]
pub async fn desktop_pick_directory(
    app: AppHandle,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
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

#[tauri::command]
pub fn desktop_read_clipboard_text(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<String, String> {
    require_bundled_origin(&window)?;
    app.clipboard()
        .read_text()
        .map_err(|e| format!("读取剪贴板失败: {e}"))
}

#[tauri::command]
pub fn desktop_write_clipboard_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|e| format!("写入剪贴板失败: {e}"))
}

#[tauri::command]
pub async fn desktop_capture_screenshot(app: AppHandle) -> Result<ScreenshotResult, String> {
    capture_region_screenshot(&app).await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionWslHubInput {
    pub distro: String,
    pub port: Option<u16>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionSshHubInput {
    pub ssh_target: String,
    pub name: Option<String>,
    pub remote_port: Option<u16>,
    pub use_tunnel: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionWslNodeInput {
    pub distro: String,
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionSshNodeInput {
    pub ssh_target: String,
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionLocalNodeInput {
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionHubResponse {
    pub provision: ProvisionResult,
    pub profile: HubProfileView,
    pub profiles: Vec<HubProfileView>,
}

#[tauri::command]
pub async fn desktop_detect_environment(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<DesktopEnvironmentInfo, String> {
    require_trusted_desktop_origin(&window, &state)?;
    Ok(detect_environment().await)
}

#[tauri::command]
pub async fn desktop_provision_local_hub(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    port: Option<u16>,
) -> Result<ProvisionHubResponse, String> {
    require_bundled_origin(&window)?;
    let port = port.unwrap_or(4318);
    let provision = provision_local_mac_hub(&app, port).await?;
    let saved = {
        let mut cfg = state.config.lock().unwrap();
        let profile = upsert_profile_with_meta(
            &mut cfg,
            Some("local-default".to_string()),
            "本机 Hub".to_string(),
            provision.url.clone(),
            true,
            ProfileMetadataPatch {
                kind: Some(HubProfileKind::LocalMac),
                wsl_distro: Some(None),
                ssh_target: Some(None),
                ssh_remote_port: Some(None),
                use_ssh_tunnel: Some(false),
            },
        )?;
        save_config(&state.config_dir, &cfg)?;
        profile
    };
    sync_bridge_to_active_profile(&app, &state).await?;
    let profiles = build_profile_views(&state);
    let view = profiles
        .iter()
        .find(|p| p.id == saved.id)
        .cloned()
        .ok_or_else(|| "保存本机 Hub 配置失败".to_string())?;
    Ok(ProvisionHubResponse {
        provision,
        profile: view,
        profiles,
    })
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
    let provision = provision_wsl_hub(&app, &distro, port).await?;
    let name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("本机 WSL ({distro})"));
    let saved = {
        let mut cfg = state.config.lock().unwrap();
        let existing_id = cfg
            .profiles
            .iter()
            .find(|p| p.kind == HubProfileKind::LocalWsl && p.wsl_distro.as_deref() == Some(distro.as_str()))
            .map(|p| p.id.clone())
            .or_else(|| Some("local-default".to_string()));
        let profile = upsert_profile_with_meta(
            &mut cfg,
            existing_id,
            name,
            provision.url.clone(),
            true,
            ProfileMetadataPatch {
                kind: Some(HubProfileKind::LocalWsl),
                wsl_distro: Some(Some(distro)),
                ssh_target: Some(None),
                ssh_remote_port: Some(None),
                use_ssh_tunnel: Some(false),
            },
        )?;
        save_config(&state.config_dir, &cfg)?;
        profile
    };
    sync_bridge_to_active_profile(&app, &state).await?;
    let profiles = build_profile_views(&state);
    let view = profiles
        .iter()
        .find(|p| p.id == saved.id)
        .cloned()
        .ok_or_else(|| "保存 WSL Hub 配置失败".to_string())?;
    Ok(ProvisionHubResponse {
        provision,
        profile: view,
        profiles,
    })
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

    let existing_id = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.kind == HubProfileKind::RemoteSsh && p.ssh_target.as_deref() == Some(ssh_target.as_str()))
            .map(|p| p.id.clone())
    };
    let candidate_id = existing_id
        .clone()
        .unwrap_or_else(|| format!("hub-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]));

    // Verify the remote Hub is actually reachable (via SSH tunnel or LAN) BEFORE persisting & activating!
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

    let Some(_reachable) = wait_for_hub_reachable(&effective_url, Duration::from_secs(12)).await else {
        if use_tunnel {
            state.ssh_tunnel.stop_active();
        }
        return Err(format!(
            "远端 SSH 部署已完成，但无法访问 Hub（{effective_url}）；请检查远端服务日志或防火墙配置"
        ));
    };

    let saved = {
        let mut cfg = state.config.lock().unwrap();
        let profile = upsert_profile_with_meta(
            &mut cfg,
            Some(candidate_id),
            display_name,
            provision.url.clone(),
            true,
            ProfileMetadataPatch {
                kind: Some(HubProfileKind::RemoteSsh),
                wsl_distro: Some(None),
                ssh_target: Some(Some(ssh_target)),
                ssh_remote_port: Some(Some(remote_port)),
                use_ssh_tunnel: Some(use_tunnel),
            },
        )?;
        save_config(&state.config_dir, &cfg)?;
        profile
    };

    sync_bridge_to_active_profile(&app, &state).await?;

    let profiles = build_profile_views(&state);
    let view = profiles
        .iter()
        .find(|p| p.id == saved.id)
        .cloned()
        .ok_or_else(|| "保存 SSH Hub 配置失败".to_string())?;
    Ok(ProvisionHubResponse {
        provision,
        profile: view,
        profiles,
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
            "当前工作台请求自动配置并启动执行节点：\n\n• 目标环境：{target_desc}\n• 节点 ID：{node_id}\n• 回连主控 Hub：{hub_url}\n\n确认后将使用你的本机权限在目标环境中安装/配置 mgs node 并连接至上述 Hub 地址。仅在你信任当前主控服务器时允许。"
        );
        app_clone
            .dialog()
            .message(message)
            .title("确认自动接入执行节点")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "允许接入".to_string(),
                "取消".to_string(),
            ))
            .blocking_show()
    })
    .await
    .map_err(|e| format!("弹出确认对话框失败: {e}"))?;
    if !approved {
        return Err("已取消自动接入执行节点".to_string());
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
    require_trusted_desktop_origin(&window, &state)?;
    let clean_hub_url = normalize_hub_url(&input.hub_url)?;
    let distro = validate_wsl_distro_name(&input.distro)?;
    confirm_native_node_provisioning(
        &app,
        format!("本机 WSL2 ({distro})"),
        clean_hub_url.clone(),
        input.node_id.clone(),
    )
    .await?;
    let result = provision_wsl_node(&app, &distro, &clean_hub_url, &input.node_id, &input.token).await?;
    // Auto-bind WSL distro mapping for seamless "Open in Editor (WSL)" immediately.
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.node_wsl_map.insert(input.node_id.trim().to_string(), distro);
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
    require_trusted_desktop_origin(&window, &state)?;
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
    provision_ssh_node(&app, &ssh_target, &clean_hub_url, &input.node_id, &input.token).await
}

#[tauri::command]
pub async fn desktop_provision_local_node(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
    input: ProvisionLocalNodeInput,
) -> Result<ProvisionResult, String> {
    require_trusted_desktop_origin(&window, &state)?;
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
    provision_local_node(&app, &clean_hub_url, &input.node_id, &input.token).await
}

#[tauri::command]
pub async fn desktop_check_update(
    window: WebviewWindow,
    state: State<'_, DesktopAppState>,
) -> Result<DesktopUpdateCheckResult, String> {
    require_trusted_desktop_origin(&window, &state)?;
    Ok(check_desktop_update().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_bundled_tauri_urls_from_loopback_hub_bridge() {
        assert!(is_bundled_tauri_url(&Url::parse("tauri://localhost/index.html").unwrap()));
        assert!(is_bundled_tauri_url(&Url::parse("http://tauri.localhost/quickbar.html").unwrap()));
        assert!(is_bundled_tauri_url(&Url::parse("https://tauri.localhost/tray.html").unwrap()));
        assert!(!is_bundled_tauri_url(&Url::parse("http://127.0.0.1:43180/").unwrap()));
        assert!(!is_bundled_tauri_url(&Url::parse("http://localhost:4318/").unwrap()));
    }

    #[test]
    fn matches_hub_origins_strictly_for_credential_binding() {
        assert!(same_url_origin("http://192.168.1.10:4318", "http://192.168.1.10:4318/"));
        assert!(same_url_origin("https://hub.example.com", "https://hub.example.com:443"));
        assert!(!same_url_origin("http://192.168.1.10:4318", "http://192.168.1.11:4318"));
        assert!(!same_url_origin("http://192.168.1.10:4318", "http://192.168.1.10:4319"));
        assert!(!same_url_origin("http://hub.example.com", "https://hub.example.com"));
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
            created_at: 1,
            updated_at: 1,
        };
        assert!(!is_profile_local_hub(&tunneled_ssh));
    }
}
