//! Resilient per-profile background Hub watchers with WebSocket event streaming,
//! exponential backoff, identity cross-checking, deduplicated badge counts, and
//! native notification emission decoupled from Tauri via [`crate::events::ClientEventSink`].
//!
//! 100% functional port of `apps/desktop/src-tauri/src/hub_watcher.rs`.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, HeaderValue, ORIGIN};
use serde_json::Value;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use url::Url;

use crate::app_settings::{load_desktop_mcp, save_desktop_mcp, sync_app_settings_to_profile};
use crate::events::{ClientEvent, SharedEventSink};
use crate::profiles::{
    DesktopConfig, HubProfile, HubProfileKind, find_profile_by_runtime_id, profile_url_port,
    save_config,
};
use crate::provisioner::{
    SshTunnelManager, WslKeepaliveStatus, cross_check_runtime_identity, is_loopback_hub_url,
    probe_hub_http, probe_local_cli_status, probe_ssh_cli_status, query_wsl_keepalive_status,
    wake_wsl_and_probe,
};
use crate::registry::{
    ConnectionRegistry, ConnectionStatus, SourceOnlineUpdate, compute_deduplicated_badge_count,
    compute_deduplicated_running_count, now_ms, parse_source_snapshot_payload,
};

/// Callback retrieving an optional Hub Bearer token / password for a `profile_id`
/// (replaces direct OS keychain calls in `hub_watcher.rs`).
pub type SecretProviderFn = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// Optional callback invoked when the joined device set or connection state changes.
pub type DevicesChangedFn = Arc<dyn Fn() + Send + Sync>;

/// Optional async callback to disable conflicting Hub-side Feishu bots when Desktop hosts Feishu.
pub type FeishuConflictCheckFn = Arc<
    dyn Fn(String, Option<String>, String) -> Pin<Box<dyn Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

/// Shared runtime context injected into [`spawn_profile_watcher`] and [`spawn_joined_watchers`].
#[derive(Clone)]
pub struct HubWatcherContext {
    pub config_dir: PathBuf,
    pub config: Arc<Mutex<DesktopConfig>>,
    pub registry: Arc<ConnectionRegistry>,
    pub ssh_tunnel: Arc<SshTunnelManager>,
    pub event_sink: SharedEventSink,
    pub secret_provider: Option<SecretProviderFn>,
    pub on_devices_changed: Option<DevicesChangedFn>,
    pub on_feishu_conflict_check: Option<FeishuConflictCheckFn>,
    http_client: reqwest::Client,
    loopback_client: reqwest::Client,
}

impl HubWatcherContext {
    pub fn new(
        config_dir: PathBuf,
        config: Arc<Mutex<DesktopConfig>>,
        registry: Arc<ConnectionRegistry>,
        ssh_tunnel: Arc<SshTunnelManager>,
        event_sink: SharedEventSink,
    ) -> Self {
        let http_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .expect("build reqwest client");
        let loopback_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .no_proxy()
            .build()
            .expect("build loopback reqwest client");
        Self {
            config_dir,
            config,
            registry,
            ssh_tunnel,
            event_sink,
            secret_provider: None,
            on_devices_changed: None,
            on_feishu_conflict_check: None,
            http_client,
            loopback_client,
        }
    }

    pub fn with_secret_provider(mut self, provider: SecretProviderFn) -> Self {
        self.secret_provider = Some(provider);
        self
    }

    pub fn with_devices_changed(mut self, cb: DevicesChangedFn) -> Self {
        self.on_devices_changed = Some(cb);
        self
    }

    pub fn with_feishu_conflict_check(mut self, cb: FeishuConflictCheckFn) -> Self {
        self.on_feishu_conflict_check = Some(cb);
        self
    }

    pub fn client_for(&self, base_url: &str) -> &reqwest::Client {
        if is_loopback_hub_url(base_url) {
            &self.loopback_client
        } else {
            &self.http_client
        }
    }

    fn load_secret(&self, profile_id: &str) -> Option<String> {
        self.secret_provider
            .as_ref()
            .and_then(|f| f(profile_id))
            .filter(|s| !s.is_empty())
    }
}

pub fn build_local_ws_url(base_url: &str) -> Option<String> {
    let mut parsed = Url::parse(base_url).ok()?;
    let scheme = if parsed.scheme() == "https" {
        "wss"
    } else {
        "ws"
    };
    parsed.set_scheme(scheme).ok()?;
    Some(format!(
        "{}/ws?scope=local",
        parsed.as_str().trim_end_matches('/')
    ))
}

pub fn hub_origin(base_url: &str) -> Option<String> {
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

fn status_label(status: ConnectionStatus) -> &'static str {
    match status {
        ConnectionStatus::Idle => "idle",
        ConnectionStatus::Connecting => "connecting",
        ConnectionStatus::Online => "online",
        ConnectionStatus::Offline => "offline",
        ConnectionStatus::AuthRequired => "auth_required",
        ConnectionStatus::IdentityMismatch => "identity_mismatch",
        ConnectionStatus::UpgradeRequired => "upgrade_required",
    }
}

/// Emits `ClientEvent::WorkspaceChanged` and `ClientEvent::BadgeCountChanged` across online
/// joined sources via `ctx.event_sink`.
pub fn emit_workspace_changed_and_badge(
    ctx: &HubWatcherContext,
    profile_id: Option<String>,
    reason: Option<String>,
) {
    let cfg = ctx.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let sources = ctx.registry.build_joined_source_snapshots(&cfg);
    let has_joined = cfg.profiles.iter().any(|p| p.include_in_workspace);
    if has_joined {
        let attention_count = compute_deduplicated_badge_count(&sources) as usize;
        let running_count = compute_deduplicated_running_count(&sources);
        ctx.event_sink
            .emit_badge_count(attention_count, running_count);
    }

    ctx.event_sink.emit_workspace_changed(profile_id, reason);
    if let Some(cb) = &ctx.on_devices_changed {
        cb();
    }
}

fn emit_connection_status(
    ctx: &HubWatcherContext,
    profile_id: &str,
    runtime_id: Option<String>,
    status: ConnectionStatus,
    error: Option<String>,
) {
    ctx.event_sink.emit(ClientEvent::ConnectionStatusChanged {
        profile_id: profile_id.to_string(),
        runtime_id,
        status: status_label(status).to_string(),
        error,
    });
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
        _ => None,
    }
}

fn maybe_emit_notification(
    ctx: &HubWatcherContext,
    profile_id: &str,
    runtime_id: &str,
    profile_name: &str,
    val: &Value,
) {
    let enabled = ctx
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .desktop_notifications_enabled;
    if !enabled {
        return;
    }
    let Some((title, body)) = build_native_notification_for_event(profile_name, val) else {
        return;
    };
    let project_id = val
        .get("projectId")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let task_id = val
        .get("taskId")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    ctx.event_sink.emit(ClientEvent::Notification {
        profile_id: Some(profile_id.to_string()),
        runtime_id: Some(runtime_id.to_string()),
        project_id,
        task_id,
        title,
        body,
    });
}

#[allow(clippy::too_many_arguments)]
async fn fetch_source_snapshot(
    client: reqwest::Client,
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

    let apply_headers = |mut req: reqwest::RequestBuilder| {
        if let Some(origin) = hub_origin(base) {
            req = req.header(ORIGIN, origin);
        }
        if let Some(tok) = bearer_token.as_deref().filter(|t| !t.is_empty()) {
            req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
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

    if let Some(snap_rt) = state_json
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && !snap_rt.eq_ignore_ascii_case(&runtime_id)
    {
        return Err((false, format!("RUNTIME_MISMATCH:{snap_rt}")));
    }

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

    let mut node_runtime_aliases = HashMap::new();
    if let Ok(res) = apply_headers(
        client
            .get(format!("{base}/api/hub/nodes"))
            .timeout(Duration::from_secs(4)),
    )
    .send()
    .await
        && res.status().is_success()
        && let Ok(v) = res.json::<Value>().await
        && let Some(nodes) = v.get("nodes").and_then(|n| n.as_array())
    {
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

    let (projects, inbox, tasks, elicitations, mobile_export_status) =
        parse_source_snapshot_payload(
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
        tokio::task::spawn_blocking(move || query_wsl_keepalive_status(distro.as_deref(), enabled))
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
/// Each joined profile runs concurrently in its own Tokio task so one slow/offline device never blocks others.
pub fn spawn_profile_watcher(ctx: HubWatcherContext, profile_id: String) -> u64 {
    let bound_runtime = {
        let cfg = ctx.config.lock().unwrap_or_else(|e| e.into_inner());
        cfg.profiles
            .iter()
            .find(|p| p.id == profile_id)
            .and_then(|p| p.runtime_id.clone())
    };
    let (generation, mut stop_rx, mut refresh_rx) = ctx
        .registry
        .begin_profile_watcher(&profile_id, bound_runtime.clone());
    emit_connection_status(
        &ctx,
        &profile_id,
        bound_runtime,
        ConnectionStatus::Connecting,
        None,
    );
    emit_workspace_changed_and_badge(&ctx, Some(profile_id.clone()), Some("connecting".into()));

    tokio::spawn(async move {
        let mut backoff_secs: u64 = 2;

        loop {
            if *stop_rx.borrow() {
                break;
            }
            let Some(profile) = ({
                let cfg = ctx.config.lock().unwrap_or_else(|e| e.into_inner());
                cfg.profiles.iter().find(|p| p.id == profile_id).cloned()
            }) else {
                break;
            };
            if !profile.include_in_workspace {
                break;
            }

            let bearer = ctx.load_secret(&profile.id);
            let keepalive = if profile.kind == HubProfileKind::LocalWsl {
                let d = profile.wsl_distro.clone();
                let en = profile.wsl_keepalive_enabled;
                tokio::task::spawn_blocking(move || query_wsl_keepalive_status(d.as_deref(), en))
                    .await
                    .unwrap_or_default()
            } else {
                WslKeepaliveStatus::default()
            };

            // Step 1: Resolve effective URL (per-profile SSH tunnel or direct URL).
            // SSH tunnel failure NEVER falls back to bare profile URL.
            let effective_url =
                if profile.kind == HubProfileKind::RemoteSsh && profile.use_ssh_tunnel {
                    let Some(ssh_target) = profile.ssh_target.clone() else {
                        let err = "该 SSH 隧道配置缺少 SSH 主机信息".to_string();
                        ctx.registry.mark_status(
                            &profile.id,
                            generation,
                            ConnectionStatus::Offline,
                            Some(err.clone()),
                            None,
                            None,
                            Some(keepalive),
                        );
                        emit_connection_status(
                            &ctx,
                            &profile.id,
                            profile.runtime_id.clone(),
                            ConnectionStatus::Offline,
                            Some(err),
                        );
                        emit_workspace_changed_and_badge(
                            &ctx,
                            Some(profile.id.clone()),
                            Some("offline".into()),
                        );
                        if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                            break;
                        }
                        continue;
                    };
                    let remote_port = profile.ssh_remote_port.unwrap_or(4318);
                    let tunnel_mgr = Arc::clone(&ctx.ssh_tunnel);
                    let pid_clone = profile.id.clone();
                    match tokio::task::spawn_blocking(move || {
                        tunnel_mgr.ensure_tunnel(&pid_clone, &ssh_target, remote_port)
                    })
                    .await
                    .map_err(|e| format!("SSH 隧道任务异常: {e}"))
                    .and_then(|r| r)
                    {
                        Ok(u) => u,
                        Err(err) => {
                            ctx.registry.mark_status(
                                &profile.id,
                                generation,
                                ConnectionStatus::Offline,
                                Some(err.clone()),
                                None,
                                None,
                                Some(keepalive),
                            );
                            emit_connection_status(
                                &ctx,
                                &profile.id,
                                profile.runtime_id.clone(),
                                ConnectionStatus::Offline,
                                Some(err),
                            );
                            emit_workspace_changed_and_badge(
                                &ctx,
                                Some(profile.id.clone()),
                                Some("offline".into()),
                            );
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
                    wake_wsl_and_probe(
                        distro,
                        &effective_url,
                        bearer.as_deref(),
                        need_cli_crosscheck,
                    )
                    .await
                } else {
                    (
                        probe_hub_http(&effective_url, bearer.as_deref()).await,
                        None,
                        None,
                    )
                }
            } else {
                let hp = probe_hub_http(&effective_url, bearer.as_deref()).await;
                let cli = if hp.reachable && need_cli_crosscheck {
                    match profile.kind {
                        HubProfileKind::RemoteSsh => {
                            if let Some(t) = profile.ssh_target.clone() {
                                tokio::task::spawn_blocking(move || probe_ssh_cli_status(&t))
                                    .await
                                    .ok()
                                    .and_then(Result::ok)
                            } else {
                                None
                            }
                        }
                        HubProfileKind::LocalMac | HubProfileKind::LocalWindows => {
                            tokio::task::spawn_blocking(probe_local_cli_status)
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
                ctx.registry.mark_status(
                    &profile.id,
                    generation,
                    ConnectionStatus::Offline,
                    Some(err_msg.clone()),
                    None,
                    None,
                    Some(keepalive),
                );
                emit_connection_status(
                    &ctx,
                    &profile.id,
                    profile.runtime_id.clone(),
                    ConnectionStatus::Offline,
                    Some(err_msg),
                );
                emit_workspace_changed_and_badge(
                    &ctx,
                    Some(profile.id.clone()),
                    Some("offline".into()),
                );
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
                let auth_err = http_probe
                    .error
                    .unwrap_or_else(|| "访问密码无效或已变更，请重新认证".to_string());
                ctx.registry.mark_status(
                    &profile.id,
                    generation,
                    ConnectionStatus::AuthRequired,
                    Some(auth_err.clone()),
                    http_probe.hub_version,
                    Some(http_probe.capabilities),
                    Some(keepalive),
                );
                emit_connection_status(
                    &ctx,
                    &profile.id,
                    profile.runtime_id.clone(),
                    ConnectionStatus::AuthRequired,
                    Some(auth_err),
                );
                emit_workspace_changed_and_badge(
                    &ctx,
                    Some(profile.id.clone()),
                    Some("auth_required".into()),
                );
                if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                    break;
                }
                backoff_secs = 2;
                continue;
            }

            // Step 3: Reject incompatible Hub servers lacking `scope-local`.
            if !http_probe.supports_scope_local() {
                let err = "目标服务不是受支持的 Mangosteen Runtime（缺少 scope-local 能力），请升级至最新 Hub"
                    .to_string();
                ctx.registry.mark_status(
                    &profile.id,
                    generation,
                    ConnectionStatus::Offline,
                    Some(err.clone()),
                    http_probe.hub_version,
                    Some(http_probe.capabilities),
                    Some(keepalive),
                );
                emit_connection_status(
                    &ctx,
                    &profile.id,
                    profile.runtime_id.clone(),
                    ConnectionStatus::Offline,
                    Some(err),
                );
                emit_workspace_changed_and_badge(
                    &ctx,
                    Some(profile.id.clone()),
                    Some("unsupported".into()),
                );
                if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                    break;
                }
                continue;
            }

            // Step 4: Cross-check CLI vs HTTP runtimeId & enforce identity binding.
            let expected_port =
                if profile.kind == HubProfileKind::RemoteSsh && profile.use_ssh_tunnel {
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
                    let err = "目标服务未上报 runtimeId，无法验证设备身份".to_string();
                    ctx.registry
                        .mark_identity_mismatch(&profile.id, generation, None, err.clone());
                    emit_connection_status(
                        &ctx,
                        &profile.id,
                        profile.runtime_id.clone(),
                        ConnectionStatus::IdentityMismatch,
                        Some(err),
                    );
                    emit_workspace_changed_and_badge(
                        &ctx,
                        Some(profile.id.clone()),
                        Some("identity_mismatch".into()),
                    );
                    if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                        break;
                    }
                    continue;
                }
                Err(err) => {
                    ctx.registry.mark_identity_mismatch(
                        &profile.id,
                        generation,
                        http_probe.runtime_id.clone(),
                        err.clone(),
                    );
                    emit_connection_status(
                        &ctx,
                        &profile.id,
                        profile.runtime_id.clone(),
                        ConnectionStatus::IdentityMismatch,
                        Some(err),
                    );
                    emit_workspace_changed_and_badge(
                        &ctx,
                        Some(profile.id.clone()),
                        Some("identity_mismatch".into()),
                    );
                    if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                        break;
                    }
                    continue;
                }
            };

            let identity_error: Option<String> = {
                let mut cfg = ctx.config.lock().unwrap_or_else(|e| e.into_inner());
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
                    if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == profile.id) {
                        p.runtime_id = Some(verified_rt.clone());
                        let _ = save_config(&ctx.config_dir, &cfg);
                    }
                    None
                }
            };

            if let Some(err) = identity_error {
                ctx.registry.mark_identity_mismatch(
                    &profile.id,
                    generation,
                    Some(verified_rt.clone()),
                    err.clone(),
                );
                emit_connection_status(
                    &ctx,
                    &profile.id,
                    Some(verified_rt),
                    ConnectionStatus::IdentityMismatch,
                    Some(err),
                );
                emit_workspace_changed_and_badge(
                    &ctx,
                    Some(profile.id.clone()),
                    Some("identity_mismatch".into()),
                );
                if !wait_for_stop_or_refresh(&mut stop_rx, &mut refresh_rx).await {
                    break;
                }
                continue;
            }

            // Step 5: Connect WS (`/ws?scope=local`) FIRST, THEN fetch initial snapshot.
            let Some(ws_url) = build_local_ws_url(&effective_url) else {
                break;
            };
            let Ok(mut ws_req) = ws_url.into_client_request() else {
                break;
            };
            if let Some(origin) = hub_origin(&effective_url)
                && let Ok(hv) = HeaderValue::from_str(&origin)
            {
                ws_req.headers_mut().insert(ORIGIN, hv);
            }
            if let Some(tok) = bearer.as_deref().filter(|t| !t.is_empty())
                && let Ok(hv) = HeaderValue::from_str(&format!("Bearer {tok}"))
            {
                ws_req.headers_mut().insert(AUTHORIZATION, hv);
            }

            let ws_stream =
                match tokio::time::timeout(Duration::from_secs(6), connect_async(ws_req)).await {
                    Ok(Ok((stream, _))) => stream,
                    _ => {
                        let err = "无法建立本机事件流 WebSocket 连接".to_string();
                        ctx.registry.mark_status(
                            &profile.id,
                            generation,
                            ConnectionStatus::Offline,
                            Some(err.clone()),
                            http_probe.hub_version,
                            Some(http_probe.capabilities),
                            Some(keepalive),
                        );
                        emit_connection_status(
                            &ctx,
                            &profile.id,
                            Some(verified_rt),
                            ConnectionStatus::Offline,
                            Some(err),
                        );
                        emit_workspace_changed_and_badge(
                            &ctx,
                            Some(profile.id.clone()),
                            Some("ws_failed".into()),
                        );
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

            type RefreshFut =
                Pin<Box<dyn Future<Output = Result<SourceOnlineUpdate, (bool, String)>> + Send>>;
            let http_client_for_refresh = ctx.client_for(&effective_url).clone();
            let make_refresh = || -> RefreshFut {
                Box::pin(fetch_source_snapshot(
                    http_client_for_refresh.clone(),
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
            let app_settings_synced = Arc::new(AtomicBool::new(false));
            let app_settings_syncing = Arc::new(AtomicBool::new(false));
            let feishu_conflict_checked = Arc::new(AtomicBool::new(false));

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
                                if ctx.registry.apply_online_snapshot(&profile.id, generation, update) {
                                    emit_connection_status(
                                        &ctx,
                                        &profile.id,
                                        Some(verified_rt.clone()),
                                        ConnectionStatus::Online,
                                        None,
                                    );
                                    emit_workspace_changed_and_badge(
                                        &ctx,
                                        Some(profile.id.clone()),
                                        Some("snapshot".into()),
                                    );

                                    // Sync Desktop app-level preferences & MCP; retry on subsequent snapshots if failed.
                                    if !app_settings_synced.load(Ordering::Acquire)
                                        && !app_settings_syncing.swap(true, Ordering::AcqRel)
                                    {
                                        let cfg_snap = ctx.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
                                        let mcp_snap = load_desktop_mcp(&ctx.config_dir);
                                        if cfg_snap.output_language.is_some()
                                            || cfg_snap.webhook.is_some()
                                            || mcp_snap.managed
                                        {
                                            let sync_client = ctx.client_for(&effective_url).clone();
                                            let sync_url = effective_url.clone();
                                            let sync_bearer = bearer.clone();
                                            let sync_pid = profile.id.clone();
                                            let ctx_c = ctx.clone();
                                            let synced_flag = Arc::clone(&app_settings_synced);
                                            let syncing_flag = Arc::clone(&app_settings_syncing);
                                            tokio::spawn(async move {
                                                let res = sync_app_settings_to_profile(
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
                                                        let _guard = ctx_c.config.lock().unwrap_or_else(|e| e.into_inner());
                                                        let mut live_mcp = load_desktop_mcp(&ctx_c.config_dir);
                                                        if owned.is_empty() {
                                                            live_mcp.managed_by_profile.remove(&sync_pid);
                                                        } else {
                                                            live_mcp.managed_by_profile.insert(sync_pid, owned);
                                                        }
                                                        let _ = save_desktop_mcp(&ctx_c.config_dir, &live_mcp);
                                                    }
                                                    synced_flag.store(true, Ordering::Release);
                                                }
                                                syncing_flag.store(false, Ordering::Release);
                                            });
                                        } else {
                                            app_settings_synced.store(true, Ordering::Release);
                                            app_settings_syncing.store(false, Ordering::Release);
                                        }
                                    }

                                    if !feishu_conflict_checked.swap(true, Ordering::AcqRel)
                                        && let Some(cb) = &ctx.on_feishu_conflict_check
                                    {
                                        let feishu_cfg = ctx.config.lock().unwrap_or_else(|e| e.into_inner()).feishu.clone();
                                        if feishu_cfg.enabled && !feishu_cfg.app_id.trim().is_empty() {
                                            let fut = cb(effective_url.clone(), bearer.clone(), feishu_cfg.app_id);
                                            tokio::spawn(fut);
                                        }
                                    }
                                }
                            }
                            Err((true, auth_err)) => {
                                ctx.registry.mark_status(
                                    &profile.id,
                                    generation,
                                    ConnectionStatus::AuthRequired,
                                    Some(auth_err.clone()),
                                    None,
                                    None,
                                    None,
                                );
                                emit_connection_status(
                                    &ctx,
                                    &profile.id,
                                    Some(verified_rt.clone()),
                                    ConnectionStatus::AuthRequired,
                                    Some(auth_err),
                                );
                                emit_workspace_changed_and_badge(
                                    &ctx,
                                    Some(profile.id.clone()),
                                    Some("auth_required".into()),
                                );
                                pause_for_auth_or_mismatch = true;
                                break;
                            }
                            Err((false, err_msg)) if err_msg.starts_with("RUNTIME_MISMATCH:") => {
                                let obs = err_msg.trim_start_matches("RUNTIME_MISMATCH:").to_string();
                                let detail = format!("运行时身份发生变化（观测到 {obs}），已阻断操作，请重新绑定");
                                ctx.registry.mark_identity_mismatch(
                                    &profile.id,
                                    generation,
                                    Some(obs),
                                    detail.clone(),
                                );
                                emit_connection_status(
                                    &ctx,
                                    &profile.id,
                                    Some(verified_rt.clone()),
                                    ConnectionStatus::IdentityMismatch,
                                    Some(detail),
                                );
                                emit_workspace_changed_and_badge(
                                    &ctx,
                                    Some(profile.id.clone()),
                                    Some("identity_mismatch".into()),
                                );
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
                                    let ev_type = val
                                        .get("type")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    let seq = val.get("seq").and_then(Value::as_u64);
                                    ctx.event_sink.emit(ClientEvent::HubEvent {
                                        profile_id: profile.id.clone(),
                                        runtime_id: Some(verified_rt.clone()),
                                        seq,
                                        event_type: ev_type.clone(),
                                        payload: val.clone(),
                                    });
                                    maybe_emit_notification(
                                        &ctx,
                                        &profile.id,
                                        &verified_rt,
                                        &profile.name,
                                        &val,
                                    );
                                    if should_refresh_for_ws_event(&ev_type) {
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
            let err = "与设备的实时连接已断开，正在重连…".to_string();
            ctx.registry.mark_status(
                &profile.id,
                generation,
                ConnectionStatus::Offline,
                Some(err.clone()),
                None,
                None,
                None,
            );
            emit_connection_status(
                &ctx,
                &profile.id,
                Some(verified_rt),
                ConnectionStatus::Offline,
                Some(err),
            );
            emit_workspace_changed_and_badge(
                &ctx,
                Some(profile.id.clone()),
                Some("disconnected".into()),
            );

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
    });

    generation
}

/// Restores watchers concurrently ONLY for profiles explicitly joined to the workspace
/// (`include_in_workspace == true`). Never auto-dials unjoined legacy profiles.
pub fn spawn_joined_watchers(ctx: HubWatcherContext) -> Vec<(String, u64)> {
    let joined_ids: Vec<String> = {
        let cfg = ctx.config.lock().unwrap_or_else(|e| e.into_inner());
        cfg.profiles
            .iter()
            .filter(|p| p.include_in_workspace)
            .map(|p| p.id.clone())
            .collect()
    };
    let mut spawned = Vec::with_capacity(joined_ids.len());
    for pid in joined_ids {
        let generation = spawn_profile_watcher(ctx.clone(), pid.clone());
        spawned.push((pid, generation));
    }
    spawned
}
