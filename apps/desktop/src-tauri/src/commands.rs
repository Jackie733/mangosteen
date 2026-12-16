use crate::bridge::BridgeTarget;
use crate::deeplink::DeepLinkTarget;
use crate::keychain::{delete_hub_password, has_hub_password, load_hub_password, store_hub_password};
use crate::profiles::{delete_profile, normalize_hub_url, save_config, upsert_profile, HubProfile};
use crate::tray::{refresh_tray_menu, show_main_window, update_tray_badge};
use crate::{launcher_manage_url, DesktopAppState};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubProfileView {
    pub id: String,
    pub name: String,
    pub url: String,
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
    pub close_to_tray: bool,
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

fn build_profile_views(state: &DesktopAppState) -> Vec<HubProfileView> {
    let cfg = state.config.lock().unwrap();
    cfg.profiles
        .iter()
        .map(|p| HubProfileView {
            id: p.id.clone(),
            name: p.name.clone(),
            url: p.url.clone(),
            has_password: has_hub_password(&state.config_dir, &p.id),
            is_active: cfg.active_profile_id.as_deref() == Some(p.id.as_str()),
            created_at: p.created_at,
            updated_at: p.updated_at,
        })
        .collect()
}

pub async fn sync_bridge_to_active_profile(app: &AppHandle, state: &DesktopAppState) -> Option<HubProfile> {
    let active = {
        let cfg = state.config.lock().unwrap();
        cfg.active_profile_id
            .as_deref()
            .and_then(|id| cfg.profiles.iter().find(|p| p.id == id))
            .cloned()
    };

    let target = active.as_ref().map(|p| BridgeTarget {
        profile_id: p.id.clone(),
        profile_name: p.name.clone(),
        base_url: p.url.clone(),
        bearer_token: load_hub_password(&state.config_dir, &p.id),
    });

    state.bridge.set_target(target).await;
    state.bump_watcher_generation();
    let cfg_clone = state.config.lock().unwrap().clone();
    refresh_tray_menu(app, &cfg_clone);
    active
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
        close_to_tray: cfg.close_to_tray,
    }
}

#[tauri::command]
pub fn desktop_list_profiles(state: State<'_, DesktopAppState>) -> Vec<HubProfileView> {
    build_profile_views(&state)
}

#[tauri::command]
pub async fn desktop_save_profile(
    app: AppHandle,
    state: State<'_, DesktopAppState>,
    input: SaveProfileInput,
) -> Result<Vec<HubProfileView>, String> {
    let activate = input.activate.unwrap_or(true);
    let saved = {
        let mut cfg = state.config.lock().unwrap();
        let profile = upsert_profile(&mut cfg, input.id, input.name, input.url, activate)?;
        save_config(&state.config_dir, &cfg)?;
        profile
    };

    if input.clear_password == Some(true) {
        delete_hub_password(&state.config_dir, &saved.id)?;
    } else if let Some(password) = input.password {
        if !password.trim().is_empty() {
            store_hub_password(&state.config_dir, &saved.id, &password)?;
        }
    }

    sync_bridge_to_active_profile(&app, &state).await;
    Ok(build_profile_views(&state))
}

#[tauri::command]
pub async fn desktop_delete_profile(
    app: AppHandle,
    state: State<'_, DesktopAppState>,
    id: String,
) -> Result<Vec<HubProfileView>, String> {
    {
        let mut cfg = state.config.lock().unwrap();
        delete_profile(&mut cfg, &id)?;
        save_config(&state.config_dir, &cfg)?;
    }
    let _ = delete_hub_password(&state.config_dir, &id);
    sync_bridge_to_active_profile(&app, &state).await;
    Ok(build_profile_views(&state))
}

#[tauri::command]
pub async fn desktop_switch_profile(
    app: AppHandle,
    state: State<'_, DesktopAppState>,
    id: String,
    navigate: Option<bool>,
) -> Result<DesktopInfo, String> {
    {
        let mut cfg = state.config.lock().unwrap();
        if !cfg.profiles.iter().any(|p| p.id == id) {
            return Err("未找到目标 Hub 配置".to_string());
        }
        cfg.active_profile_id = Some(id);
        save_config(&state.config_dir, &cfg)?;
    }

    sync_bridge_to_active_profile(&app, &state).await;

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
    state: State<'_, DesktopAppState>,
    url: String,
    profile_id: Option<String>,
    password: Option<String>,
) -> Result<HubProbeResult, String> {
    let base_url = match normalize_hub_url(&url) {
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
    };

    let bearer = password
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            profile_id
                .as_deref()
                .and_then(|id| load_hub_password(&state.config_dir, id))
        });

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    {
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

    let auth_json = auth_res.json::<serde_json::Value>().await.unwrap_or_default();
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
            .json::<serde_json::Value>()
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
    show_main_window(&app);
    if let Some(win) = app.get_webview_window("main") {
        win.navigate(target).map_err(|e| format!("打开工作台失败: {e}"))?;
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
pub fn desktop_set_close_to_tray(
    state: State<'_, DesktopAppState>,
    enabled: bool,
) -> Result<bool, String> {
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
