use crate::bridge::BridgeRouteMode;
use crate::keychain::{delete_named_secret, has_named_secret, load_named_secret, store_named_secret};
use crate::profiles::{save_config, DesktopFeishuConfig, DesktopFeishuDefaultTarget};
use crate::registry::ConnectionStatus;
use crate::{is_bundled_tauri_url, DesktopAppState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use uuid::Uuid;

pub const FEISHU_SECRET_NAME: &str = "feishu_app_secret";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopFeishuFocusView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_name: Option<String>,
    pub project_id: String,
    pub task_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopFeishuSettingsView {
    pub enabled: bool,
    pub app_id: String,
    pub open_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_target: Option<DesktopFeishuDefaultTarget>,
    pub secret_set: bool,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connected_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus: Option<DesktopFeishuFocusView>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflict_devices: Vec<String>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDesktopFeishuInput {
    pub enabled: Option<bool>,
    pub app_id: Option<String>,
    pub open_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub default_target: Option<Option<DesktopFeishuDefaultTarget>>,
    pub app_secret: Option<String>,
    pub clear_secret: Option<bool>,
}

struct RuntimeInner {
    generation: u64,
    state: String,
    error: Option<String>,
    connected_at: Option<u64>,
    focus: Option<DesktopFeishuFocusView>,
    conflict_devices: Vec<String>,
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    pending_acks: HashMap<String, oneshot::Sender<Result<(), String>>>,
}

impl Default for RuntimeInner {
    fn default() -> Self {
        Self {
            generation: 0,
            state: "disabled".to_string(),
            error: None,
            connected_at: None,
            focus: None,
            conflict_devices: Vec::new(),
            child: None,
            stdin: None,
            pending_acks: HashMap::new(),
        }
    }
}

#[derive(Clone)]
pub struct DesktopFeishuManager {
    inner: Arc<Mutex<RuntimeInner>>,
    reconcile_lock: Arc<tokio::sync::Mutex<()>>,
}

impl Default for DesktopFeishuManager {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(RuntimeInner::default())),
            reconcile_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

fn runtime_secret_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join("secrets").join("feishu_runtime.secret")
}

fn write_runtime_secret_file(config_dir: &Path, secret: &str) -> Result<PathBuf, String> {
    let path = runtime_secret_file_path(config_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建飞书运行密钥目录失败: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    fs::write(&path, format!("{secret}\n")).map_err(|e| format!("写入飞书运行密钥失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(path)
}

fn remove_runtime_secret_file(config_dir: &Path) {
    let _ = fs::remove_file(runtime_secret_file_path(config_dir));
}

fn resolve_mgs_daemon_command() -> Option<(String, Vec<String>)> {
    if let Ok(raw) = std::env::var("MANGOSTEEN_FEISHU_CLI") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some((trimmed.to_string(), vec!["desktop-feishu".to_string()]));
        }
    }

    // 1. Sibling `mgs` binary next to desktop executable (bundled sidecar layout).
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            #[cfg(windows)]
            let cand = dir.join("mgs.exe");
            #[cfg(not(windows))]
            let cand = dir.join("mgs");
            if cand.is_file() {
                return Some((
                    cand.to_string_lossy().to_string(),
                    vec!["desktop-feishu".to_string()],
                ));
            }
        }
    }

    // 2. Installed `mgs` in standard user paths or PATH.
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        #[cfg(windows)]
        {
            candidates.push(home.join(".local").join("bin").join("mgs.exe"));
            candidates.push(home.join(".mangosteen").join("bin").join("mgs.exe"));
        }
        #[cfg(not(windows))]
        {
            candidates.push(home.join(".local").join("bin").join("mgs"));
            candidates.push(home.join(".mangosteen").join("bin").join("mgs"));
            candidates.push(PathBuf::from("/usr/local/bin/mgs"));
            candidates.push(PathBuf::from("/opt/homebrew/bin/mgs"));
        }
    }
    for cand in candidates {
        if cand.is_file() {
            return Some((
                cand.to_string_lossy().to_string(),
                vec!["desktop-feishu".to_string()],
            ));
        }
    }

    // 3. Dev workspace fallback (`bun run src/cli/index.ts desktop-feishu`).
    if let Ok(cwd) = std::env::current_dir() {
        for base in [cwd.clone(), cwd.join("..").join("..")] {
            let cli_entry = base.join("src").join("cli").join("index.ts");
            if cli_entry.is_file() {
                return Some((
                    "bun".to_string(),
                    vec![
                        "run".to_string(),
                        cli_entry.to_string_lossy().to_string(),
                        "desktop-feishu".to_string(),
                    ],
                ));
            }
        }
    }

    // 4. Bare `mgs` on PATH.
    if Command::new("mgs")
        .arg("--help")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok()
    {
        return Some(("mgs".to_string(), vec!["desktop-feishu".to_string()]));
    }

    None
}

pub fn build_feishu_context_snapshot(state: &DesktopAppState) -> Value {
    let cfg = state.config.lock().unwrap().clone();
    let sources = state
        .registry
        .build_joined_source_snapshots(&cfg, &state.bridge);

    let devices: Vec<Value> = sources
        .iter()
        .map(|s| {
            let online = s.status == ConnectionStatus::Online && !s.stale;
            let projects: Vec<Value> = s
                .projects
                .iter()
                .map(|p| {
                    json!({
                        "id": p.id,
                        "name": p.name,
                        "root": p.root,
                        "isGeneral": p.is_general,
                    })
                })
                .collect();
            json!({
                "profileId": s.profile_id,
                "profileName": s.name,
                "runtimeId": s.runtime_id,
                "generation": s.generation,
                "apiBaseUrl": s.api_base_url,
                "online": online,
                "isLocalHost": crate::profiles::is_local_host_profile_kind(&s.kind),
                "projects": projects,
            })
        })
        .collect();

    let public_base_url = cfg
        .webhook
        .as_ref()
        .map(|w| w.public_base_url.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "mangosteen://open".to_string());

    json!({
        "publicBaseUrl": public_base_url,
        "defaultGeneralProfileId": cfg.default_general_profile_id,
        "defaultTarget": cfg.feishu.default_target,
        "devices": devices,
    })
}

pub fn validate_feishu_update(
    cfg: &mut DesktopFeishuConfig,
    input: &UpdateDesktopFeishuInput,
) -> Result<(), String> {
    if let Some(enabled) = input.enabled {
        cfg.enabled = enabled;
    }
    if let Some(ref app_id) = input.app_id {
        let trimmed = app_id.trim();
        if !trimmed.is_empty() && (!trimmed.starts_with("cli_") || trimmed.len() > 64) {
            return Err("App ID 格式不正确（应以 cli_ 开头）".to_string());
        }
        cfg.app_id = trimmed.to_string();
    }
    if let Some(ref open_id) = input.open_id {
        let trimmed = open_id.trim();
        if !trimmed.is_empty() && (!trimmed.starts_with("ou_") || trimmed.len() > 80) {
            return Err("open_id 格式不正确（应以 ou_ 开头）".to_string());
        }
        cfg.open_id = trimmed.to_string();
    }
    if let Some(ref target_opt) = input.default_target {
        cfg.default_target = target_opt.clone().filter(|t| {
            !t.profile_id.trim().is_empty() && !t.project_id.trim().is_empty()
        });
    }
    Ok(())
}

/// Disables a Hub-side Feishu bot on a single device if it is enabled with the same `app_id`.
/// Returns `true` if a conflicting Hub bot was disabled.
pub async fn disable_conflicting_feishu_on_profile(
    client: &reqwest::Client,
    base_url: &str,
    bearer: Option<&str>,
    app_id: &str,
) -> bool {
    if app_id.trim().is_empty() {
        return false;
    }
    let base = base_url.trim_end_matches('/');
    let mut get_req = client
        .get(format!("{base}/api/hub/feishu"))
        .timeout(Duration::from_secs(4));
    if let Some(tok) = bearer.filter(|t| !t.trim().is_empty()) {
        get_req = get_req.header("Authorization", format!("Bearer {}", tok.trim()));
    }
    let Ok(resp) = get_req.send().await else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(val) = resp.json::<Value>().await else {
        return false;
    };
    let remote_enabled = val.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let remote_app_id = val.get("appId").and_then(|v| v.as_str()).unwrap_or("");
    let remote_source = val.get("source").and_then(|v| v.as_str()).unwrap_or("settings");
    if remote_enabled && remote_app_id.eq_ignore_ascii_case(app_id.trim()) && remote_source != "env" {
        let mut put_req = client
            .put(format!("{base}/api/hub/feishu"))
            .timeout(Duration::from_secs(5))
            .json(&json!({ "enabled": false }));
        if let Some(tok) = bearer.filter(|t| !t.trim().is_empty()) {
            put_req = put_req.header("Authorization", format!("Bearer {}", tok.trim()));
        }
        return put_req.send().await.is_ok_and(|r| r.status().is_success());
    }
    false
}

/// Checks all online joined devices and automatically disables any Hub-side Feishu bot using
/// the same `app_id` so two WebSocket clients never fight over inbound Feishu events.
/// Returns `(name, base_url, bearer)` of disabled devices so callers can roll back on spawn failure.
async fn disable_conflicting_device_feishu(
    state: &DesktopAppState,
    app_id: &str,
) -> Vec<(String, String, Option<String>)> {
    if app_id.trim().is_empty() {
        return Vec::new();
    }
    let cfg = state.config.lock().unwrap().clone();
    let mut targets = Vec::new();
    for p in cfg.profiles.iter().filter(|p| p.include_in_workspace) {
        if let Some(route) = state.bridge.route_for(&p.id, BridgeRouteMode::Local) {
            targets.push((p.name.clone(), route.base_url, route.bearer_token));
        }
    }
    let mut disabled = Vec::new();
    for (name, base_url, bearer) in targets {
        if disable_conflicting_feishu_on_profile(
            &state.bridge.client,
            &base_url,
            bearer.as_deref(),
            app_id,
        )
        .await
        {
            disabled.push((name, base_url, bearer));
        }
    }
    disabled
}

async fn rollback_disabled_device_feishu(
    client: &reqwest::Client,
    disabled: &[(String, String, Option<String>)],
) {
    for (_, base_url, bearer) in disabled {
        let base = base_url.trim_end_matches('/');
        let mut put_req = client
            .put(format!("{base}/api/hub/feishu"))
            .timeout(Duration::from_secs(5))
            .json(&json!({ "enabled": true }));
        if let Some(tok) = bearer.as_deref().filter(|t| !t.trim().is_empty()) {
            put_req = put_req.header("Authorization", format!("Bearer {}", tok.trim()));
        }
        let _ = put_req.send().await;
    }
}

impl DesktopFeishuManager {
    pub fn build_view(&self, state: &DesktopAppState) -> DesktopFeishuSettingsView {
        let cfg = state.config.lock().unwrap().feishu.clone();
        let secret_set = has_named_secret(&state.config_dir, FEISHU_SECRET_NAME);
        let guard = self.inner.lock().unwrap();
        DesktopFeishuSettingsView {
            enabled: cfg.enabled,
            app_id: cfg.app_id,
            open_id: cfg.open_id,
            default_target: cfg.default_target,
            secret_set,
            state: guard.state.clone(),
            error: guard.error.clone(),
            connected_at: guard.connected_at,
            focus: guard.focus.clone(),
            conflict_devices: guard.conflict_devices.clone(),
        }
    }

    fn emit_status(&self, app: &AppHandle) {
        let state = app.state::<DesktopAppState>();
        let view = self.build_view(&state);
        if let Some(main_win) = app.get_webview_window("main") {
            if main_win.url().ok().is_some_and(|u| is_bundled_tauri_url(&u)) {
                let _ = app.emit_to("main", "desktop:feishu-status", &view);
            }
        }
    }

    pub fn stop(&self, config_dir: &Path) {
        let mut guard = self.inner.lock().unwrap();
        guard.generation += 1;
        if let Some(mut stdin) = guard.stdin.take() {
            let _ = writeln!(stdin, r#"{{"type":"stop"}}"#);
            let _ = stdin.flush();
        }
        if let Some(mut child) = guard.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        for (_, tx) in guard.pending_acks.drain() {
            let _ = tx.send(Err("飞书机器人已停止".to_string()));
        }
        remove_runtime_secret_file(config_dir);
    }

    pub fn notify_devices_changed(&self, state: &DesktopAppState) {
        let snapshot = build_feishu_context_snapshot(state);
        state.bridge.set_feishu_context(snapshot);
        let mut guard = self.inner.lock().unwrap();
        if let Some(stdin) = guard.stdin.as_mut() {
            let _ = writeln!(stdin, r#"{{"type":"reload_devices"}}"#);
            let _ = stdin.flush();
        }
    }

    pub async fn reconcile(&self, app: &AppHandle) -> DesktopFeishuSettingsView {
        // Serialize all reconcile attempts so an older enable can never outlive a newer disable
        // or overwrite a newer child handle.
        let _reconcile_guard = self.reconcile_lock.lock().await;

        let state = app.state::<DesktopAppState>();
        let config_dir = state.config_dir.clone();
        let cfg = state.config.lock().unwrap().feishu.clone();
        let secret = load_named_secret(&config_dir, FEISHU_SECRET_NAME);

        // Update context snapshot before spawning.
        state.bridge.set_feishu_context(build_feishu_context_snapshot(&state));

        // Stop previous instance cleanly.
        self.stop(&config_dir);

        if !cfg.enabled {
            {
                let mut guard = self.inner.lock().unwrap();
                guard.state = "disabled".to_string();
                guard.error = None;
                guard.connected_at = None;
                guard.conflict_devices.clear();
            }
            self.emit_status(app);
            return self.build_view(&state);
        }

        let Some(secret_val) = secret.filter(|s| !s.trim().is_empty()) else {
            {
                let mut guard = self.inner.lock().unwrap();
                guard.state = "incomplete".to_string();
                guard.error = Some("已启用，但 App Secret 尚未填写".to_string());
                guard.connected_at = None;
            }
            self.emit_status(app);
            return self.build_view(&state);
        };

        if cfg.app_id.trim().is_empty() || cfg.open_id.trim().is_empty() {
            {
                let mut guard = self.inner.lock().unwrap();
                guard.state = "incomplete".to_string();
                guard.error = Some("已启用，但 App ID 或 open_id 尚未填写完整".to_string());
                guard.connected_at = None;
            }
            self.emit_status(app);
            return self.build_view(&state);
        }

        // Verify local runtime & secret file FIRST before touching any existing Hub Feishu bots.
        let Some((program, args)) = resolve_mgs_daemon_command() else {
            {
                let mut guard = self.inner.lock().unwrap();
                guard.state = "failed".to_string();
                guard.error = Some(
                    "本机未检测到 mgs 运行时，无法启动桌面端托管飞书桥接（请先安装 mgs CLI）"
                        .to_string(),
                );
                guard.connected_at = None;
                guard.conflict_devices.clear();
            }
            self.emit_status(app);
            return self.build_view(&state);
        };

        let secret_file = match write_runtime_secret_file(&config_dir, &secret_val) {
            Ok(p) => p,
            Err(err) => {
                {
                    let mut guard = self.inner.lock().unwrap();
                    guard.state = "failed".to_string();
                    guard.error = Some(err);
                    guard.connected_at = None;
                    guard.conflict_devices.clear();
                }
                self.emit_status(app);
                return self.build_view(&state);
            }
        };

        // Prevent dual-connection conflicts on joined devices using the same App ID (rollback on spawn error).
        let disabled_devices = disable_conflicting_device_feishu(&state, &cfg.app_id).await;
        let conflicts: Vec<String> = disabled_devices.iter().map(|(n, _, _)| n.clone()).collect();

        // Re-check latest saved config after awaiting network I/O.
        let latest_enabled = state.config.lock().unwrap().feishu.enabled;
        if !latest_enabled {
            remove_runtime_secret_file(&config_dir);
            rollback_disabled_device_feishu(&state.bridge.client, &disabled_devices).await;
            {
                let mut guard = self.inner.lock().unwrap();
                guard.state = "disabled".to_string();
                guard.error = None;
                guard.connected_at = None;
                guard.conflict_devices.clear();
            }
            self.emit_status(app);
            return self.build_view(&state);
        }

        let context_url = format!(
            "http://127.0.0.1:{}/__desktop/feishu-context",
            state.bridge_port
        );
        let state_path = config_dir.join("feishu-desktop-state.json");

        let mut cmd = Command::new(&program);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env("MANGOSTEEN_DESKTOP_FEISHU_CONTEXT_URL", context_url)
            .env("MANGOSTEEN_DESKTOP_INTERNAL_TOKEN", state.bridge.internal_token())
            .env("MANGOSTEEN_FEISHU_APP_ID", cfg.app_id.trim())
            .env("MANGOSTEEN_FEISHU_OPEN_ID", cfg.open_id.trim())
            .env("MANGOSTEEN_FEISHU_APP_SECRET_FILE", &secret_file)
            .env("MANGOSTEEN_DESKTOP_FEISHU_STATE_PATH", &state_path);

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                remove_runtime_secret_file(&config_dir);
                rollback_disabled_device_feishu(&state.bridge.client, &disabled_devices).await;
                {
                    let mut guard = self.inner.lock().unwrap();
                    guard.state = "failed".to_string();
                    guard.error = Some(format!("启动桌面飞书桥接失败: {err}"));
                    guard.connected_at = None;
                    guard.conflict_devices.clear();
                }
                self.emit_status(app);
                return self.build_view(&state);
            }
        };

        let stdin = child.stdin.take();
        let stdout = child.stdout.take();

        let my_gen = {
            let mut guard = self.inner.lock().unwrap();
            guard.generation += 1;
            guard.state = "connecting".to_string();
            guard.error = None;
            guard.connected_at = None;
            guard.conflict_devices = conflicts;
            guard.child = Some(child);
            guard.stdin = stdin;
            guard.generation
        };
        self.emit_status(app);

        if let Some(out) = stdout {
            let mgr = self.clone();
            let app_clone = app.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(out);
                for line in reader.lines().map_while(Result::ok) {
                    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };
                    let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    match msg_type {
                        "status" => {
                            let should_emit = {
                                let mut guard = mgr.inner.lock().unwrap();
                                if guard.generation != my_gen {
                                    break;
                                }
                                if let Some(st) = val.get("state").and_then(|v| v.as_str()) {
                                    guard.state = st.to_string();
                                }
                                guard.error = val
                                    .get("error")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string);
                                guard.connected_at =
                                    val.get("connectedAt").and_then(|v| v.as_u64());
                                guard.focus = val
                                    .get("focus")
                                    .filter(|v| !v.is_null())
                                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                                true
                            };
                            if should_emit {
                                mgr.emit_status(&app_clone);
                            }
                        }
                        "ack" => {
                            let req_id = val
                                .get("reqId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                            let err = val
                                .get("error")
                                .and_then(|v| v.as_str())
                                .unwrap_or("操作失败")
                                .to_string();
                            let tx = mgr.inner.lock().unwrap().pending_acks.remove(&req_id);
                            if let Some(tx) = tx {
                                let _ = tx.send(if ok { Ok(()) } else { Err(err) });
                            }
                        }
                        _ => {}
                    }
                }
                // Process exited unexpectedly while still active generation.
                let exited_unexpectedly = {
                    let mut guard = mgr.inner.lock().unwrap();
                    if guard.generation == my_gen && guard.state != "disabled" {
                        if guard.state != "failed" {
                            guard.state = "failed".to_string();
                            guard.error = Some("飞书托管桥接进程已退出，请重新保存以重启".to_string());
                        }
                        guard.stdin = None;
                        for (_, tx) in guard.pending_acks.drain() {
                            let _ = tx.send(Err("飞书桥接进程已退出".to_string()));
                        }
                        true
                    } else {
                        false
                    }
                };
                if exited_unexpectedly {
                    mgr.emit_status(&app_clone);
                }
            });
        }

        self.build_view(&state)
    }

    async fn send_command_and_wait(&self, payload: Value) -> Result<(), String> {
        let req_id = Uuid::new_v4().to_string();
        let mut obj = payload;
        if let Some(map) = obj.as_object_mut() {
            map.insert("reqId".to_string(), json!(req_id));
        }
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.inner.lock().unwrap();
            if guard.stdin.is_none() {
                return Err("飞书机器人未运行".to_string());
            }
            guard.pending_acks.insert(req_id.clone(), tx);
            let write_ok = guard
                .stdin
                .as_mut()
                .is_some_and(|stdin| writeln!(stdin, "{}", obj).is_ok() && stdin.flush().is_ok());
            if !write_ok {
                guard.pending_acks.remove(&req_id);
                return Err("向飞书桥接发送指令失败".to_string());
            }
        }
        match tokio::time::timeout(Duration::from_secs(12), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("飞书桥接连接已关闭".to_string()),
            Err(_) => {
                self.inner.lock().unwrap().pending_acks.remove(&req_id);
                Err("等待飞书响应超时".to_string())
            }
        }
    }

    pub async fn send_test(&self) -> Result<(), String> {
        self.send_command_and_wait(json!({ "type": "test" })).await
    }

    pub async fn clear_focus(&self, task_id: &str) -> Result<(), String> {
        self.send_command_and_wait(json!({ "type": "clear_focus", "taskId": task_id }))
            .await
    }
}

pub async fn update_feishu_config_and_reconcile(
    app: &AppHandle,
    state: &DesktopAppState,
    input: UpdateDesktopFeishuInput,
) -> Result<DesktopFeishuSettingsView, String> {
    // Validate config fields FIRST before mutating keychain secrets or saving to disk.
    let next_feishu = {
        let cfg = state.config.lock().unwrap();
        let mut candidate = cfg.feishu.clone();
        validate_feishu_update(&mut candidate, &input)?;
        candidate
    };

    if input.clear_secret == Some(true) {
        delete_named_secret(&state.config_dir, FEISHU_SECRET_NAME)?;
    } else if let Some(ref secret) = input.app_secret {
        if !secret.trim().is_empty() {
            store_named_secret(&state.config_dir, FEISHU_SECRET_NAME, secret.trim())?;
        }
    }
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.feishu = next_feishu;
        save_config(&state.config_dir, &cfg)?;
    }
    Ok(state.feishu_manager.reconcile(app).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_null_default_target_clears_saved_target() {
        let mut cfg = DesktopFeishuConfig {
            enabled: true,
            app_id: "cli_abc".into(),
            open_id: "ou_xyz".into(),
            default_target: Some(DesktopFeishuDefaultTarget {
                profile_id: "wsl".into(),
                project_id: "demo".into(),
            }),
        };

        // Omitted key -> preserves existing target
        let omitted: UpdateDesktopFeishuInput = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert!(omitted.default_target.is_none());
        validate_feishu_update(&mut cfg, &omitted).unwrap();
        assert!(cfg.default_target.is_some());

        // Explicit null -> clears back to automatic
        let explicit_null: UpdateDesktopFeishuInput =
            serde_json::from_str(r#"{"defaultTarget":null}"#).unwrap();
        assert_eq!(explicit_null.default_target, Some(None));
        validate_feishu_update(&mut cfg, &explicit_null).unwrap();
        assert!(cfg.default_target.is_none());
    }

    #[test]
    fn validates_feishu_app_id_and_open_id_prefixes() {
        let mut cfg = DesktopFeishuConfig::default();
        assert!(validate_feishu_update(
            &mut cfg,
            &UpdateDesktopFeishuInput {
                app_id: Some("bad_id".into()),
                ..Default::default()
            }
        )
        .is_err());

        assert!(validate_feishu_update(
            &mut cfg,
            &UpdateDesktopFeishuInput {
                open_id: Some("wrong_open_id".into()),
                ..Default::default()
            }
        )
        .is_err());

        validate_feishu_update(
            &mut cfg,
            &UpdateDesktopFeishuInput {
                enabled: Some(true),
                app_id: Some("cli_a1b2c3".into()),
                open_id: Some("ou_x1y2z3".into()),
                default_target: Some(Some(DesktopFeishuDefaultTarget {
                    profile_id: "wsl-ubuntu".into(),
                    project_id: "__general__".into(),
                })),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(cfg.enabled);
        assert_eq!(cfg.app_id, "cli_a1b2c3");
        assert_eq!(cfg.open_id, "ou_x1y2z3");
        assert_eq!(
            cfg.default_target.as_ref().map(|t| t.profile_id.as_str()),
            Some("wsl-ubuntu")
        );
    }
}
