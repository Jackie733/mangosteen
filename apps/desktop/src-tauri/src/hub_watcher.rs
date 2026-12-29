use crate::bridge::{BridgeRouteMode, BridgeRouteRegistration, BridgeState};
use crate::keychain::load_hub_password;
use crate::profiles::{
    find_profile_by_runtime_id, profile_url_port, save_config, HubProfile, HubProfileKind,
};
use crate::provisioner::{
    cross_check_runtime_identity, is_loopback_hub_url, probe_hub_http, probe_local_cli_status,
    probe_ssh_cli_status, query_wsl_keepalive_status, wake_wsl_and_probe, WslKeepaliveStatus,
};
use crate::registry::{
    compute_deduplicated_badge_count, now_ms, parse_source_snapshot_payload, ConnectionStatus,
    SourceOnlineUpdate,
};
use crate::tray::update_tray_badge;
use crate::windows::{QUICKBAR_LABEL, TRAY_POPOVER_LABEL};
use crate::{is_bundled_tauri_url, DesktopAppState};
use futures_util::StreamExt;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};
use url::Url;

fn build_local_ws_url(base_url: &str) -> Option<String> {
    let mut parsed = Url::parse(base_url).ok()?;
    let scheme = if parsed.scheme() == "https" { "wss" } else { "ws" };
    parsed.set_scheme(scheme).ok()?;
    Some(format!(
        "{}/ws?scope=local",
        parsed.as_str().trim_end_matches('/')
    ))
}

fn hub_origin(base_url: &str) -> Option<String> {
    let parsed = Url::parse(base_url).ok()?;
    let host = parsed.host_str()?;
    let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{}://{}{}", parsed.scheme(), host, port))
}

/// Returns `true` for discrete Hub events that warrant refreshing the profile's workspace snapshot.
/// Explicitly ignores high-frequency streaming token/log events (`run.delta`, `run.log`, etc.).
pub fn should_refresh_for_ws_event(ev_type: &str) -> bool {
    let trimmed = ev_type.trim();
    if trimmed.is_empty() {
        return false;
    }
    if matches!(
        trimmed,
        "run.delta"
            | "run.log"
            | "run.trace"
            | "terminal.output"
            | "terminal.data"
            | "ping"
            | "pong"
            | "heartbeat"
    ) {
        return false;
    }
    matches!(
        trimmed,
        "hub.updated"
            | "task.created"
            | "task.updated"
            | "task.deleted"
            | "task.closed"
            | "task.attention"
            | "run.started"
            | "run.ended"
            | "run.updated"
            | "elicitation.pending"
            | "elicitation.resolved"
            | "project.added"
            | "project.updated"
            | "project.removed"
            | "project.activated"
            | "preferences.updated"
            | "node.updated"
            | "node.connected"
            | "node.disconnected"
            | "node_export.updated"
            | "snapshot"
    ) || trimmed.starts_with("task.")
        || trimmed.starts_with("elicitation.")
        || trimmed.starts_with("project.")
        || trimmed.starts_with("hub.")
}

/// Emits payload-free `desktop:workspace-changed` strictly to bundled UI windows (never to remote detail pages)
/// and synchronizes the deduplicated OS tray badge count across online joined sources.
pub fn emit_workspace_changed_and_badge(app: &AppHandle) {
    let state = app.state::<DesktopAppState>();
    let cfg = state.config.lock().unwrap().clone();
    let sources = state
        .registry
        .build_joined_source_snapshots(&cfg, &state.bridge);
    let has_joined = cfg.profiles.iter().any(|p| p.include_in_workspace);
    if has_joined {
        let badge = compute_deduplicated_badge_count(&sources);
        update_tray_badge(app, badge);
    }

    let _ = app.emit_to(QUICKBAR_LABEL, "desktop:workspace-changed", ());
    let _ = app.emit_to(TRAY_POPOVER_LABEL, "desktop:workspace-changed", ());
    if let Some(main_win) = app.get_webview_window("main") {
        if main_win.url().ok().is_some_and(|u| is_bundled_tauri_url(&u)) {
            let _ = app.emit_to("main", "desktop:workspace-changed", ());
        }
    }
    state.feishu_manager.notify_devices_changed(&state);
}

/// Pure WS event -> native OS notification mapper (always prefixed with device name).
/// Handles the real nested `run.ended` payload (`{ taskId, ephemeral?, run: { action, status, errorSummary } }`)
/// and `task.attention` (including `kind: "elicitation"`, which already carries `taskTitle` + `body`).
pub fn build_native_notification_for_event(
    profile_name: &str,
    val: &Value,
) -> Option<(String, String)> {
    let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match ev_type {
        "automation.updated" => {
            let title = val.get("title")?.as_str()?;
            let body = val.get("body")?.as_str()?;
            Some((format!("[{profile_name}] {title}"), body.to_string()))
        }
        "task.attention" => {
            let raw_title = val
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Mangosteen · 需要处理");
            let raw_body = val
                .get("body")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let task_title = val
                .get("taskTitle")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let body = match (task_title, raw_body.is_empty()) {
                (Some(tt), false) if !raw_body.contains(tt) => format!("「{tt}」：{raw_body}"),
                (Some(tt), true) => format!("「{tt}」"),
                (_, false) => raw_body.to_string(),
                (None, true) => String::new(),
            };
            Some((format!("[{profile_name}] {raw_title}"), body))
        }
        "run.ended" => {
            // Automated /ask has its own notification preference and result summary.
            if val.get("ephemeral").and_then(|v| v.as_bool()) == Some(true)
                || val.get("automation").and_then(|v| v.as_bool()) == Some(true)
            {
                return None;
            }
            let run_obj = val.get("run").filter(|v| v.is_object());
            let action = run_obj
                .and_then(|r| r.get("action"))
                .or_else(|| val.get("action"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let status = run_obj
                .and_then(|r| r.get("status"))
                .or_else(|| val.get("status"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if action == "summarize" || status == "cancelled" || status.is_empty() {
                return None;
            }
            let subject = val
                .get("taskTitle")
                .or_else(|| run_obj.and_then(|r| r.get("taskTitle")))
                .or_else(|| val.get("taskId"))
                .or_else(|| run_obj.and_then(|r| r.get("taskId")))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("任务");

            match status {
                "failed" => {
                    let err = run_obj
                        .and_then(|r| r.get("errorSummary").or_else(|| r.get("error")))
                        .or_else(|| val.get("errorSummary").or_else(|| val.get("error")))
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or("运行失败");
                    Some((
                        format!("[{profile_name}] Mangosteen · 任务失败"),
                        format!("「{subject}」：{err}"),
                    ))
                }
                "succeeded" | "completed" => Some((
                    format!("[{profile_name}] Mangosteen · 任务已完成"),
                    format!("「{subject}」已完成，等待查看"),
                )),
                _ => None,
            }
        }
        // `elicitation.pending` is always paired with `task.attention` (`kind: "elicitation"`)
        // carrying the resolved `taskTitle` and `body`, so firing on `task.attention` avoids duplication.
        _ => None,
    }
}

/// Dispatches native OS notifications centrally from each joined profile's local WS watcher,
/// always displaying the originating device name and respecting user focus/preferences.
fn maybe_dispatch_native_notification(app: &AppHandle, profile_name: &str, val: &Value) {
    let notifications_enabled = app
        .state::<DesktopAppState>()
        .config
        .lock()
        .unwrap()
        .desktop_notifications_enabled;
    if !notifications_enabled {
        return;
    }

    let Some((title, body)) = build_native_notification_for_event(profile_name, val) else {
        return;
    };

    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(false);
        let focused = win.is_focused().unwrap_or(false);
        if visible && focused {
            return;
        }
    }

    let mut builder = app.notification().builder().title(title);
    if !body.is_empty() {
        builder = builder.body(body);
    }
    let _ = builder.show();
}

async fn fetch_source_snapshot(
    bridge: BridgeState,
    profile: HubProfile,
    effective_url: String,
    bearer_token: Option<String>,
    runtime_id: String,
    generation: u64,
    hub_version: Option<String>,
    capabilities: Vec<String>,
    pid: Option<u32>,
) -> Result<SourceOnlineUpdate, (bool, String)> {
    let base = effective_url.trim_end_matches('/');
    let client = bridge.client_for(base);

    let apply_headers = |mut req: reqwest::RequestBuilder| {
        if let Some(origin) = hub_origin(base) {
            req = req.header("Origin", origin);
        }
        if let Some(tok) = bearer_token.as_deref().filter(|t| !t.is_empty()) {
            req = req.header("Authorization", format!("Bearer {tok}"));
        }
        req
    };

    let state_url = format!("{base}/api/hub/state?scope=local");
    let state_res = apply_headers(client.get(&state_url).timeout(Duration::from_secs(6)))
        .send()
        .await
        .map_err(|e| (false, format!("拉取本机快照失败: {e}")))?;
    if state_res.status() == reqwest::StatusCode::UNAUTHORIZED
        || state_res.status() == reqwest::StatusCode::FORBIDDEN
    {
        return Err((true, "认证已失效，请重新输入访问密码".to_string()));
    }
    if !state_res.status().is_success() {
        return Err((
            false,
            format!("拉取本机快照返回 HTTP {}", state_res.status().as_u16()),
        ));
    }
    let state_json = state_res
        .json::<Value>()
        .await
        .map_err(|e| (false, format!("解析本机快照失败: {e}")))?;

    // Verify runtimeId on the snapshot itself if present.
    if let Some(snap_rt) = state_json
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !snap_rt.eq_ignore_ascii_case(&runtime_id) {
            return Err((
                false,
                format!("RUNTIME_MISMATCH:{snap_rt}"),
            ));
        }
    }

    // Fetch local-only attention queue (best effort).
    let attention_json = match apply_headers(
        client
            .get(format!("{base}/api/hub/attention?scope=local"))
            .timeout(Duration::from_secs(5)),
    )
    .send()
    .await
    {
        Ok(res) if res.status().is_success() => res.json::<Value>().await.ok(),
        _ => None,
    };

    // Fetch local-only mobile export status (best effort).
    let node_export_json = match apply_headers(
        client
            .get(format!("{base}/api/hub/node-export"))
            .timeout(Duration::from_secs(4)),
    )
    .send()
    .await
    {
        Ok(res) if res.status().is_success() => res.json::<Value>().await.ok(),
        _ => None,
    };

    // Fetch nodeId -> runtimeId aliases (best effort, solely for M4 `wsl::demo` deeplink resolution).
    let mut node_runtime_aliases = HashMap::new();
    if let Ok(res) = apply_headers(
        client
            .get(format!("{base}/api/hub/nodes"))
            .timeout(Duration::from_secs(4)),
    )
    .send()
    .await
    {
        if res.status().is_success() {
            if let Ok(v) = res.json::<Value>().await {
                if let Some(nodes) = v.get("nodes").and_then(|n| n.as_array()) {
                    for node in nodes {
                        let Some(nid) = node.get("id").and_then(|x| x.as_str()) else {
                            continue;
                        };
                        if nid.is_empty() || nid == "local" {
                            continue;
                        }
                        if let Some(rid) = node
                            .get("runtimeId")
                            .and_then(|x| x.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            node_runtime_aliases.insert(nid.to_string(), rid.to_string());
                        }
                    }
                }
            }
        }
    }

    let (projects, inbox, tasks, elicitations, mobile_export_status) = parse_source_snapshot_payload(
        &profile.id,
        &profile.name,
        &runtime_id,
        generation,
        &state_json,
        attention_json.as_ref(),
        node_export_json.as_ref(),
    );

    let keepalive_status = if profile.kind == HubProfileKind::LocalWsl {
        let distro = profile.wsl_distro.clone();
        let enabled = profile.wsl_keepalive_enabled;
        tauri::async_runtime::spawn_blocking(move || {
            query_wsl_keepalive_status(distro.as_deref(), enabled)
        })
        .await
        .unwrap_or_default()
    } else {
        WslKeepaliveStatus::default()
    };

    Ok(SourceOnlineUpdate {
        runtime_id,
        effective_url,
        hub_version,
        capabilities,
        pid,
        projects,
        inbox,
        tasks,
        elicitations,
        mobile_export_status,
        keepalive_status,
        node_runtime_aliases,
        seen_at: now_ms(),
    })
}

async fn wait_for_stop_or_refresh(
    stop_rx: &mut watch::Receiver<bool>,
    refresh_rx: &mut mpsc::UnboundedReceiver<()>,
) -> bool {
    loop {
        if *stop_rx.borrow() {
            return false;
        }
        tokio::select! {
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    return false;
                }
            }
            msg = refresh_rx.recv() => {
                return msg.is_some();
            }
        }
    }
}

async fn sleep_or_interrupt(
    dur: Duration,
    stop_rx: &mut watch::Receiver<bool>,
    refresh_rx: &mut mpsc::UnboundedReceiver<()>,
) -> bool {
    if *stop_rx.borrow() {
        return false;
    }
    tokio::select! {
        changed = stop_rx.changed() => !(changed.is_err() || *stop_rx.borrow()),
        msg = refresh_rx.recv() => msg.is_some(),
        _ = tokio::time::sleep(dur) => !*stop_rx.borrow(),
    }
}

/// Spawns an independent resilient watcher for a single joined profile.
/// Each joined profile runs concurrently in its own task so one slow/offline device never blocks others.
pub fn spawn_profile_watcher(app: AppHandle, profile_id: String) -> u64 {
    let state = app.state::<DesktopAppState>();
    let bound_runtime = {
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .find(|p| p.id == profile_id)
            .and_then(|p| p.runtime_id.clone())
    };
    let (generation, mut stop_rx, mut refresh_rx) = state
        .registry
        .begin_profile_watcher(&profile_id, bound_runtime);
    emit_workspace_changed_and_badge(&app);

    tauri::async_runtime::spawn(async move {
        let mut backoff_secs: u64 = 2;

        loop {
            if *stop_rx.borrow() {
                break;
            }
            let state = app.state::<DesktopAppState>();
            let Some(profile) = ({
                let cfg = state.config.lock().unwrap();
                cfg.profiles.iter().find(|p| p.id == profile_id).cloned()
            }) else {
                break;
            };
            if !profile.include_in_workspace {
                break;
            }

            let bearer = load_hub_password(&state.config_dir, &profile.id);
            let keepalive = if profile.kind == HubProfileKind::LocalWsl {
                let d = profile.wsl_distro.clone();
                let en = profile.wsl_keepalive_enabled;
                tauri::async_runtime::spawn_blocking(move || {
                    query_wsl_keepalive_status(d.as_deref(), en)
                })
                .await
                .unwrap_or_default()
            } else {
                WslKeepaliveStatus::default()
            };

            // Step 1: Resolve effective URL (per-profile SSH tunnel or WSL wake / direct URL).
            // SSH tunnel failure NEVER falls back to bare profile URL!
            let effective_url = if profile.kind == HubProfileKind::RemoteSsh && profile.use_ssh_tunnel
            {
                let Some(ssh_target) = profile.ssh_target.clone() else {
                    state.registry.mark_status(
                        &profile.id,
                        generation,
                        ConnectionStatus::Offline,
                        Some("该 SSH 隧道配置缺少 SSH 主机信息".to_string()),
                        None,
                        None,
                        Some(keepalive),
                    );
                    emit_workspace_changed_and_badge(&app);
                    if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                        break;
                    }
                    continue;
                };
                let remote_port = profile.ssh_remote_port.unwrap_or(4318);
                let tunnel_mgr = state.ssh_tunnel.clone();
                let pid_clone = profile.id.clone();
                match tauri::async_runtime::spawn_blocking(move || {
                    tunnel_mgr.ensure_tunnel(&pid_clone, &ssh_target, remote_port)
                })
                .await
                .map_err(|e| format!("SSH 隧道任务异常: {e}"))
                .and_then(|r| r)
                {
                    Ok(u) => u,
                    Err(err) => {
                        state.bridge.revoke_profile(&profile.id, generation);
                        state.registry.mark_status(
                            &profile.id,
                            generation,
                            ConnectionStatus::Offline,
                            Some(err),
                            None,
                            None,
                            Some(keepalive),
                        );
                        emit_workspace_changed_and_badge(&app);
                        if !sleep_or_interrupt(
                            Duration::from_secs(backoff_secs),
                            &mut stop_rx,
                            &mut refresh_rx,
                        )
                        .await
                        {
                            break;
                        }
                        backoff_secs = (backoff_secs * 2).min(15);
                        continue;
                    }
                }
            } else {
                profile.url.clone()
            };

            if *stop_rx.borrow() {
                break;
            }

            // Step 2: Probe health, auth, WSL on-demand wakeup, and CLI identity cross-check.
            let need_cli_crosscheck = profile.runtime_id.is_none();
            let (http_probe, cli_probe, wake_err) = if profile.kind == HubProfileKind::LocalWsl {
                if let Some(ref distro) = profile.wsl_distro {
                    wake_wsl_and_probe(distro, &effective_url, bearer.as_deref(), need_cli_crosscheck)
                        .await
                } else {
                    (probe_hub_http(&effective_url, bearer.as_deref()).await, None, None)
                }
            } else {
                let hp = probe_hub_http(&effective_url, bearer.as_deref()).await;
                let cli = if hp.reachable && need_cli_crosscheck {
                    match profile.kind {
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
                        _ => None,
                    }
                } else {
                    None
                };
                (hp, cli, None)
            };

            if *stop_rx.borrow() {
                break;
            }

            if !http_probe.reachable {
                let err_msg = wake_err
                    .or(http_probe.error)
                    .unwrap_or_else(|| "目标设备不可达".to_string());
                state.registry.mark_status(
                    &profile.id,
                    generation,
                    ConnectionStatus::Offline,
                    Some(err_msg),
                    None,
                    None,
                    Some(keepalive),
                );
                emit_workspace_changed_and_badge(&app);
                if !sleep_or_interrupt(
                    Duration::from_secs(backoff_secs),
                    &mut stop_rx,
                    &mut refresh_rx,
                )
                .await
                {
                    break;
                }
                backoff_secs = (backoff_secs * 2).min(15);
                continue;
            }

            if http_probe.auth_required && !http_probe.authenticated {
                state.bridge.revoke_mode(&profile.id, BridgeRouteMode::Local);
                state.registry.mark_status(
                    &profile.id,
                    generation,
                    ConnectionStatus::AuthRequired,
                    http_probe
                        .error
                        .or_else(|| Some("访问密码无效或已变更，请重新认证".to_string())),
                    http_probe.hub_version,
                    Some(http_probe.capabilities),
                    Some(keepalive),
                );
                emit_workspace_changed_and_badge(&app);
                // M3 §4: Auth failure stops retrying and waits for user re-auth.
                if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                    break;
                }
                backoff_secs = 2;
                continue;
            }

            // Step 3: Legacy server lacking `scope-local` capability -> UpgradeRequired (never mix into workspace!).
            if !http_probe.supports_scope_local() {
                state.bridge.revoke_mode(&profile.id, BridgeRouteMode::Local);
                let _ = state
                    .bridge
                    .register_route(BridgeRouteRegistration {
                        profile_id: profile.id.clone(),
                        profile_name: profile.name.clone(),
                        runtime_id: http_probe.runtime_id.clone(),
                        generation,
                        mode: BridgeRouteMode::Aggregated,
                        base_url: effective_url.clone(),
                        bearer_token: bearer.clone(),
                        fallback_port: profile.fallback_bridge_port,
                    })
                    .await;
                state.registry.mark_status(
                    &profile.id,
                    generation,
                    ConnectionStatus::UpgradeRequired,
                    Some(
                        "目标服务缺少 scope-local 能力，请升级至最新版或以「打开原聚合视图」访问"
                            .to_string(),
                    ),
                    http_probe.hub_version,
                    Some(http_probe.capabilities),
                    Some(keepalive),
                );
                emit_workspace_changed_and_badge(&app);
                if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                    break;
                }
                continue;
            }

            // Step 4: Cross-check CLI vs HTTP runtimeId & enforce identity binding.
            let expected_port = if profile.kind == HubProfileKind::RemoteSsh && profile.use_ssh_tunnel
            {
                profile.ssh_remote_port.unwrap_or(4318)
            } else {
                profile_url_port(&profile.url)
            };

            let verified_rt = match cross_check_runtime_identity(
                cli_probe.as_ref(),
                expected_port,
                http_probe.runtime_id.as_deref(),
            ) {
                Ok(Some(rid)) => rid,
                Ok(None) => {
                    state.bridge.revoke_profile(&profile.id, generation);
                    state.registry.mark_identity_mismatch(
                        &profile.id,
                        generation,
                        None,
                        "目标服务未上报 runtimeId，无法验证设备身份".to_string(),
                    );
                    emit_workspace_changed_and_badge(&app);
                    if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                        break;
                    }
                    continue;
                }
                Err(err) => {
                    state.bridge.revoke_profile(&profile.id, generation);
                    state.registry.mark_identity_mismatch(
                        &profile.id,
                        generation,
                        http_probe.runtime_id.clone(),
                        err,
                    );
                    emit_workspace_changed_and_badge(&app);
                    if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                        break;
                    }
                    continue;
                }
            };

            // Check bound runtimeId mismatch and cross-profile duplicate runtimeId.
            let identity_error: Option<String> = {
                let mut cfg = state.config.lock().unwrap();
                if let Some(dup) = find_profile_by_runtime_id(&cfg, &verified_rt, Some(&profile.id))
                {
                    Some(format!(
                        "该设备（runtimeId={}）已绑定到配置「{}」，请使用已有连接",
                        verified_rt, dup.name
                    ))
                } else if let Some(ref expected_bound) = profile.runtime_id {
                    if !expected_bound.eq_ignore_ascii_case(&verified_rt) {
                        Some(format!(
                            "设备身份不匹配：已绑定 {}，当前目标返回 {}。已阻断所有操作，请前往连接管理显式重新绑定。",
                            expected_bound, verified_rt
                        ))
                    } else {
                        None
                    }
                } else {
                    // First trusted connection: bind `HubProfile.id <-> runtimeId`.
                    if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == profile.id) {
                        p.runtime_id = Some(verified_rt.clone());
                        let _ = save_config(&state.config_dir, &cfg);
                    }
                    None
                }
            };

            if let Some(err) = identity_error {
                state.bridge.revoke_profile(&profile.id, generation);
                state.registry.mark_identity_mismatch(
                    &profile.id,
                    generation,
                    Some(verified_rt),
                    err,
                );
                emit_workspace_changed_and_badge(&app);
                // Block all operations until explicit rebind in `#manage`.
                if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                    break;
                }
                continue;
            }

            // Step 5: Register local & aggregated bridge routes for this profile + generation.
            if let Ok(local_snap) = state
                .bridge
                .register_route(BridgeRouteRegistration {
                    profile_id: profile.id.clone(),
                    profile_name: profile.name.clone(),
                    runtime_id: Some(verified_rt.clone()),
                    generation,
                    mode: BridgeRouteMode::Local,
                    base_url: effective_url.clone(),
                    bearer_token: bearer.clone(),
                    fallback_port: profile.fallback_bridge_port,
                })
                .await
            {
                if state.bridge.strategy
                    == crate::bridge::BridgeRoutingStrategy::PerProfilePortFallback
                    && profile.fallback_bridge_port != Some(local_snap.port)
                {
                    let mut cfg = state.config.lock().unwrap();
                    if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == profile.id) {
                        p.fallback_bridge_port = Some(local_snap.port);
                        let _ = save_config(&state.config_dir, &cfg);
                    }
                }
            }

            // Also keep explicit legacy aggregated route ready on its separate `agg-<hash>.localhost` host.
            let _ = state
                .bridge
                .register_route(BridgeRouteRegistration {
                    profile_id: profile.id.clone(),
                    profile_name: profile.name.clone(),
                    runtime_id: Some(verified_rt.clone()),
                    generation,
                    mode: BridgeRouteMode::Aggregated,
                    base_url: effective_url.clone(),
                    bearer_token: bearer.clone(),
                    fallback_port: None,
                })
                .await;

            // Step 6: M3 §4 — Connect WS (`/ws?scope=local`) FIRST, THEN fetch snapshot!
            let Some(ws_url) = build_local_ws_url(&effective_url) else {
                break;
            };
            let Ok(mut ws_req) = ws_url.into_client_request() else {
                break;
            };
            if let Some(origin) = hub_origin(&effective_url) {
                if let Ok(hv) = http::HeaderValue::from_str(&origin) {
                    ws_req.headers_mut().insert("Origin", hv);
                }
            }
            if let Some(tok) = bearer.as_deref().filter(|t| !t.is_empty()) {
                if let Ok(hv) = http::HeaderValue::from_str(&format!("Bearer {tok}")) {
                    ws_req.headers_mut().insert("Authorization", hv);
                }
            }

            let ws_stream = match tokio::time::timeout(
                Duration::from_secs(6),
                connect_async(ws_req),
            )
            .await
            {
                Ok(Ok((stream, _))) => stream,
                _ => {
                    state.registry.mark_status(
                        &profile.id,
                        generation,
                        ConnectionStatus::Offline,
                        Some("无法建立本机事件流 WebSocket 连接".to_string()),
                        http_probe.hub_version,
                        Some(http_probe.capabilities),
                        Some(keepalive),
                    );
                    emit_workspace_changed_and_badge(&app);
                    if !sleep_or_interrupt(
                        Duration::from_secs(backoff_secs),
                        &mut stop_rx,
                        &mut refresh_rx,
                    )
                    .await
                    {
                        break;
                    }
                    backoff_secs = (backoff_secs * 2).min(15);
                    continue;
                }
            };

            backoff_secs = 2;
            let (_, mut read) = ws_stream.split();

            // Coalesced single-in-flight snapshot refresher (immediately starts initial snapshot after WS connects).
            type RefreshFut =
                Pin<Box<dyn Future<Output = Result<SourceOnlineUpdate, (bool, String)>> + Send>>;
            let make_refresh = || -> RefreshFut {
                Box::pin(fetch_source_snapshot(
                    state.bridge.clone(),
                    profile.clone(),
                    effective_url.clone(),
                    bearer.clone(),
                    verified_rt.clone(),
                    generation,
                    http_probe.hub_version.clone(),
                    http_probe.capabilities.clone(),
                    http_probe.pid,
                ))
            };

            let mut refresh_in_flight: Option<RefreshFut> = Some(make_refresh());
            let mut refresh_pending = false;
            let mut pause_for_auth_or_mismatch = false;
            let app_settings_synced = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let app_settings_syncing = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let feishu_conflict_checked = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

            loop {
                tokio::select! {
                    changed = stop_rx.changed() => {
                        if changed.is_err() || *stop_rx.borrow() {
                            break;
                        }
                    }
                    req = refresh_rx.recv() => {
                        if req.is_none() {
                            break;
                        }
                        if refresh_in_flight.is_some() {
                            refresh_pending = true;
                        } else {
                            refresh_in_flight = Some(make_refresh());
                        }
                    }
                    res = async {
                        match refresh_in_flight.as_mut() {
                            Some(fut) => fut.await,
                            None => std::future::pending().await,
                        }
                    } => {
                        refresh_in_flight = None;
                        match res {
                            Ok(update) => {
                                if state.registry.apply_online_snapshot(&profile.id, generation, update) {
                                    emit_workspace_changed_and_badge(&app);

                                    // Sync Desktop app-level preferences & MCP; retry on subsequent snapshots if a prior attempt failed.
                                    if !app_settings_synced.load(std::sync::atomic::Ordering::Acquire)
                                        && !app_settings_syncing.swap(true, std::sync::atomic::Ordering::AcqRel)
                                    {
                                        let cfg_snap = state.config.lock().unwrap().clone();
                                        let mcp_snap = crate::app_settings::load_desktop_mcp(&state.config_dir);
                                        if cfg_snap.output_language.is_some()
                                            || cfg_snap.webhook.is_some()
                                            || mcp_snap.managed
                                        {
                                            let sync_client = state.bridge.client.clone();
                                            let sync_url = effective_url.clone();
                                            let sync_bearer = bearer.clone();
                                            let sync_pid = profile.id.clone();
                                            let app_c = app.clone();
                                            let synced_flag = app_settings_synced.clone();
                                            let syncing_flag = app_settings_syncing.clone();
                                            tauri::async_runtime::spawn(async move {
                                                let res = crate::app_settings::sync_app_settings_to_profile(
                                                    &sync_client,
                                                    &sync_url,
                                                    sync_bearer.as_deref(),
                                                    &sync_pid,
                                                    &cfg_snap,
                                                    &mcp_snap,
                                                )
                                                .await;
                                                if let Ok(owned_opt) = res {
                                                    if let Some(owned) = owned_opt {
                                                        let st = app_c.state::<DesktopAppState>();
                                                        let _guard = st.config.lock().unwrap();
                                                        let mut live_mcp = crate::app_settings::load_desktop_mcp(&st.config_dir);
                                                        if owned.is_empty() {
                                                            live_mcp.managed_by_profile.remove(&sync_pid);
                                                        } else {
                                                            live_mcp.managed_by_profile.insert(sync_pid, owned);
                                                        }
                                                        let _ = crate::app_settings::save_desktop_mcp(&st.config_dir, &live_mcp);
                                                    }
                                                    synced_flag.store(true, std::sync::atomic::Ordering::Release);
                                                }
                                                syncing_flag.store(false, std::sync::atomic::Ordering::Release);
                                            });
                                        } else {
                                            app_settings_synced.store(true, std::sync::atomic::Ordering::Release);
                                            app_settings_syncing.store(false, std::sync::atomic::Ordering::Release);
                                        }
                                    }

                                    // Prevent late-connecting devices from running a duplicate Hub Feishu bot with the same App ID.
                                    if !feishu_conflict_checked.swap(true, std::sync::atomic::Ordering::AcqRel) {
                                        let feishu_cfg = state.config.lock().unwrap().feishu.clone();
                                        if feishu_cfg.enabled && !feishu_cfg.app_id.trim().is_empty() {
                                            let sync_client = state.bridge.client.clone();
                                            let sync_url = effective_url.clone();
                                            let sync_bearer = bearer.clone();
                                            let app_id = feishu_cfg.app_id;
                                            tauri::async_runtime::spawn(async move {
                                                let _ = crate::feishu_daemon::disable_conflicting_feishu_on_profile(
                                                    &sync_client,
                                                    &sync_url,
                                                    sync_bearer.as_deref(),
                                                    &app_id,
                                                )
                                                .await;
                                            });
                                        }
                                    }
                                }
                            }
                            Err((true, auth_err)) => {
                                state.bridge.revoke_mode(&profile.id, BridgeRouteMode::Local);
                                state.registry.mark_status(
                                    &profile.id,
                                    generation,
                                    ConnectionStatus::AuthRequired,
                                    Some(auth_err),
                                    None,
                                    None,
                                    None,
                                );
                                emit_workspace_changed_and_badge(&app);
                                pause_for_auth_or_mismatch = true;
                                break;
                            }
                            Err((false, err_msg)) if err_msg.starts_with("RUNTIME_MISMATCH:") => {
                                let obs = err_msg.trim_start_matches("RUNTIME_MISMATCH:").to_string();
                                state.bridge.revoke_profile(&profile.id, generation);
                                state.registry.mark_identity_mismatch(
                                    &profile.id,
                                    generation,
                                    Some(obs.clone()),
                                    format!("运行时身份发生变化（观测到 {obs}），已阻断操作，请重新绑定"),
                                );
                                emit_workspace_changed_and_badge(&app);
                                pause_for_auth_or_mismatch = true;
                                break;
                            }
                            Err((false, _transient)) => {
                                // Keep WS loop alive; if WS also dies, outer loop marks offline & retries.
                            }
                        }
                        if refresh_pending {
                            refresh_pending = false;
                            refresh_in_flight = Some(make_refresh());
                        }
                    }
                    next = read.next() => {
                        match next {
                            Some(Ok(Message::Text(text))) => {
                                if let Ok(val) = serde_json::from_str::<Value>(text.as_str()) {
                                    maybe_dispatch_native_notification(&app, &profile.name, &val);
                                    let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                                    if ev_type == "automation.updated" {
                                        if let Some(main) = app.get_webview_window("main") {
                                            if main.url().ok().is_some_and(|u| is_bundled_tauri_url(&u)) {
                                                let _ = app.emit_to("main", "desktop:automation-updated", serde_json::json!({
                                                    "profileId": profile.id,
                                                    "attentionCount": val["attentionCount"].as_u64().unwrap_or(0),
                                                    "title": val["title"],
                                                    "body": val["body"],
                                                }));
                                            }
                                        }
                                    }
                                    if should_refresh_for_ws_event(ev_type) {
                                        if refresh_in_flight.is_some() {
                                            refresh_pending = true;
                                        } else {
                                            refresh_in_flight = Some(make_refresh());
                                        }
                                    }
                                }
                            }
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }

            if *stop_rx.borrow() {
                break;
            }
            if pause_for_auth_or_mismatch {
                if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                    break;
                }
                continue;
            }

            // WS disconnected: degrade to Offline (preserve stale project names, clear live counts) and reconnect.
            state.registry.mark_status(
                &profile.id,
                generation,
                ConnectionStatus::Offline,
                Some("与设备的实时连接已断开，正在重连…".to_string()),
                None,
                None,
                None,
            );
            emit_workspace_changed_and_badge(&app);

            if !sleep_or_interrupt(
                Duration::from_secs(backoff_secs),
                &mut stop_rx,
                &mut refresh_rx,
            )
            .await
            {
                break;
            }
            backoff_secs = (backoff_secs * 2).min(15);
        }

        // Suppress unused-import warning when loopback check isn't needed directly here.
        let _ = is_loopback_hub_url;
    });

    generation
}

/// Restores watchers concurrently ONLY for profiles explicitly joined to the workspace
/// (`include_in_workspace == true`). Never auto-dials unjoined legacy profiles.
pub fn spawn_joined_watchers(app: &AppHandle) {
    let joined_ids: Vec<String> = {
        let state = app.state::<DesktopAppState>();
        let cfg = state.config.lock().unwrap();
        cfg.profiles
            .iter()
            .filter(|p| p.include_in_workspace)
            .map(|p| p.id.clone())
            .collect()
    };
    for pid in joined_ids {
        spawn_profile_watcher(app.clone(), pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_discrete_events_and_ignores_streaming_token_deltas() {
        assert!(!should_refresh_for_ws_event("run.delta"));
        assert!(!should_refresh_for_ws_event("run.log"));
        assert!(!should_refresh_for_ws_event("terminal.output"));
        assert!(!should_refresh_for_ws_event("pong"));
        assert!(!should_refresh_for_ws_event(""));

        assert!(should_refresh_for_ws_event("hub.updated"));
        assert!(should_refresh_for_ws_event("task.updated"));
        assert!(should_refresh_for_ws_event("task.attention"));
        assert!(should_refresh_for_ws_event("run.started"));
        assert!(should_refresh_for_ws_event("run.ended"));
        assert!(should_refresh_for_ws_event("elicitation.pending"));
        assert!(should_refresh_for_ws_event("elicitation.resolved"));
        assert!(should_refresh_for_ws_event("preferences.updated"));
    }

    #[test]
    fn only_notifiable_automation_results_raise_native_alerts() {
        let ask = serde_json::json!({
            "type": "run.ended", "automation": true, "run": { "action": "ask", "status": "succeeded" }
        });
        assert_eq!(build_native_notification_for_event("WSL", &ask), None);
        let update = serde_json::json!({"type": "automation.updated", "attentionCount": 0});
        assert_eq!(build_native_notification_for_event("WSL", &update), None);
        let notice = serde_json::json!({"type": "automation.updated", "title": "晨报", "body": "2 个需求"});
        assert_eq!(
            build_native_notification_for_event("WSL", &notice),
            Some(("[WSL] 晨报".into(), "2 个需求".into()))
        );
    }

    #[test]
    fn constructs_scope_local_ws_url() {
        assert_eq!(
            build_local_ws_url("http://127.0.0.1:4318/").as_deref(),
            Some("ws://127.0.0.1:4318/ws?scope=local")
        );
        assert_eq!(
            build_local_ws_url("https://hub.example.com").as_deref(),
            Some("wss://hub.example.com/ws?scope=local")
        );
    }

    #[test]
    fn maps_nested_run_ended_and_elicitation_task_attention_notifications_accurately() {
        // Summarize, cancelled, and ephemeral runs must NEVER fire notifications.
        assert_eq!(
            build_native_notification_for_event(
                "WSL",
                &serde_json::json!({
                    "type": "run.ended",
                    "taskId": "task-abc123",
                    "run": { "action": "summarize", "status": "succeeded" }
                })
            ),
            None
        );
        assert_eq!(
            build_native_notification_for_event(
                "WSL",
                &serde_json::json!({
                    "type": "run.ended",
                    "taskId": "task-abc123",
                    "run": { "action": "code", "status": "cancelled", "errorSummary": "已手动停止" }
                })
            ),
            None
        );
        assert_eq!(
            build_native_notification_for_event(
                "WSL",
                &serde_json::json!({
                    "type": "run.ended",
                    "taskId": "task-abc123",
                    "ephemeral": true,
                    "run": { "action": "code", "status": "failed", "errorSummary": "retry" }
                })
            ),
            None
        );

        // Nested failed run reports failure with real errorSummary and device prefix.
        let (title_fail, body_fail) = build_native_notification_for_event(
            "Ubuntu",
            &serde_json::json!({
                "type": "run.ended",
                "taskId": "task-abc123",
                "run": { "action": "code", "status": "failed", "errorSummary": "typecheck exited 1" }
            }),
        )
        .unwrap();
        assert_eq!(title_fail, "[Ubuntu] Mangosteen · 任务失败");
        assert_eq!(body_fail, "「task-abc123」：typecheck exited 1");

        // Nested succeeded run reports completion cleanly.
        let (title_ok, body_ok) = build_native_notification_for_event(
            "WSL",
            &serde_json::json!({
                "type": "run.ended",
                "taskId": "task-xyz789",
                "run": { "action": "code", "status": "succeeded" }
            }),
        )
        .unwrap();
        assert_eq!(title_ok, "[WSL] Mangosteen · 任务已完成");
        assert!(body_ok.contains("task-xyz789"));

        // `elicitation.pending` does not duplicate; paired `task.attention` (`kind: "elicitation"`) fires with real taskTitle + body!
        assert_eq!(
            build_native_notification_for_event(
                "WSL",
                &serde_json::json!({
                    "type": "elicitation.pending",
                    "item": { "taskId": "task-abc123", "message": "Confirm deploy?" }
                })
            ),
            None
        );
        let (title_elicit, body_elicit) = build_native_notification_for_event(
            "WSL",
            &serde_json::json!({
                "type": "task.attention",
                "kind": "elicitation",
                "taskId": "task-abc123",
                "taskTitle": "Deploy API",
                "title": "Mangosteen · 需要你确认信息",
                "body": "Confirm deploy?"
            }),
        )
        .unwrap();
        assert_eq!(title_elicit, "[WSL] Mangosteen · 需要你确认信息");
        assert_eq!(body_elicit, "「Deploy API」：Confirm deploy?");
    }
}
