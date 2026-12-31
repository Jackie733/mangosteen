//! Lifecycle manager for the Feishu private-chat bot inside the Hub.
//!
//! Resolves config (environment variables first, fail-closed on invalid env; then saved
//! `hub.json` + `0o600` secret file), serializes (re)connects with generation guards,
//! tracks connection status & focus view, and supports injectable channel starters for tests.
//!
//! Mirrors `src/hub/channels/feishu_manager.ts`.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_core::engine::read_task_state_or_null;
use mgs_protocol::{GENERAL_WORKSPACE_ID, MangosteenError, MangosteenErrorCode, MangosteenResult};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;

use crate::channels::channel_store::{ChannelStore, normalize_task_ref_node_id};
use crate::channels::controller::{
    ChannelAttentionEvent, ModelsResolver, ProjectsResolver, TaskUpdatedCallback,
};
use crate::channels::feishu::{
    FeishuChannelHandle, FeishuConfig, FeishuConnectionCallbacks, FeishuEnvConfig, FeishuSendError,
    StartFeishuChannelDeps, clear_feishu_secret_in_hub, feishu_channel_state_path_in_hub,
    read_feishu_env_config, read_feishu_secret_in_hub, start_feishu_channel,
    write_feishu_secret_in_hub,
};
use crate::channels::workspace_backend::{
    BoxFuture, ChannelWorkspace, ChannelWorkspaceBackend, visible_models_from_harnesses,
};
use crate::notifications::build_task_deep_link;
use crate::registry::{
    is_valid_feishu_app_id, is_valid_feishu_open_id, read_hub_config_in_hub, resolve_hub_dir,
    update_hub_feishu_config_in_hub,
};
use crate::types::{HarnessInfo, HubFeishuConfig};

const TEST_MESSAGE: &str = "Mangosteen · 测试消息：飞书机器人连接正常。发送 /help 查看可用命令。";

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeishuConnectionState {
    Disabled,
    Incomplete,
    Connecting,
    Connected,
    Reconnecting,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeishuConfigSource {
    Env,
    Settings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeishuFocusView {
    pub project_id: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeishuSettingsView {
    /// `env` means `MANGOSTEEN_FEISHU_*` variables manage the bot and the UI is read-only.
    pub source: FeishuConfigSource,
    pub enabled: bool,
    pub app_id: String,
    pub open_id: String,
    pub default_project_id: String,
    pub secret_set: bool,
    pub state: FeishuConnectionState,
    pub error: Option<String>,
    pub connected_at: Option<i64>,
    pub focus: Option<FeishuFocusView>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeishuSettingsUpdate {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub app_id: Option<String>,
    #[serde(default)]
    pub open_id: Option<String>,
    #[serde(default)]
    pub default_project_id: Option<String>,
    #[serde(default)]
    pub app_secret: Option<String>,
    #[serde(default)]
    pub clear_secret: Option<bool>,
}

/// Abstract handle managed by `FeishuChannelManager` (implemented by `FeishuChannelHandle` and test fakes).
pub trait ManagedFeishuChannel: Send + Sync {
    fn send_text<'a>(&'a self, text: &'a str) -> BoxFuture<'a, Result<(), FeishuSendError>>;
    fn notify_attention(&self, event: ChannelAttentionEvent);
    fn stop(&self);
}

impl ManagedFeishuChannel for FeishuChannelHandle {
    fn send_text<'a>(&'a self, text: &'a str) -> BoxFuture<'a, Result<(), FeishuSendError>> {
        Box::pin(async move { FeishuChannelHandle::send_text(self, text).await })
    }

    fn notify_attention(&self, event: ChannelAttentionEvent) {
        FeishuChannelHandle::notify_attention(self, event);
    }

    fn stop(&self) {
        FeishuChannelHandle::stop(self);
    }
}

pub type FeishuChannelStarter = Arc<
    dyn Fn(
            FeishuConfig,
            StartFeishuChannelDeps,
            FeishuConnectionCallbacks,
        ) -> BoxFuture<'static, MangosteenResult<Arc<dyn ManagedFeishuChannel>>>
        + Send
        + Sync,
>;

pub type HarnessesSnapshotProvider = Arc<dyn Fn() -> Vec<HarnessInfo> + Send + Sync>;
pub type EnvConfigReader = Arc<dyn Fn() -> FeishuEnvConfig + Send + Sync>;
pub type StatusChangeCallback = Arc<dyn Fn() + Send + Sync>;

/// Channel workspace & event dependencies passed into `FeishuChannelManager`.
pub struct FeishuManagerChannelDeps {
    pub general: ChannelWorkspace,
    pub projects: ProjectsResolver,
    pub backend: Arc<dyn ChannelWorkspaceBackend>,
    pub list_models: Option<ModelsResolver>,
    pub harnesses_snapshot: Option<HarnessesSnapshotProvider>,
    pub progress_throttle_ms: Option<u64>,
    pub on_task_updated: TaskUpdatedCallback,
}

pub struct FeishuChannelManagerOptions {
    pub channel: FeishuManagerChannelDeps,
    pub on_status_change: StatusChangeCallback,
    /// Optional hub directory override (defaults to `resolve_hub_dir()`). Useful for isolated tests.
    pub hub_dir: Option<PathBuf>,
    /// Injectable channel starter for tests.
    pub start_channel: Option<FeishuChannelStarter>,
    /// Injectable `ChannelStore` for tests.
    pub store: Option<ChannelStore>,
    /// Injectable env config reader for deterministic tests (avoids mutating process env in parallel tests).
    pub read_env: Option<EnvConfigReader>,
}

struct ManagerState {
    handle: Option<Arc<dyn ManagedFeishuChannel>>,
    generation: u64,
    state: FeishuConnectionState,
    error: Option<String>,
    connected_at: Option<i64>,
    stopped: bool,
    store: Option<ChannelStore>,
}

struct FeishuChannelManagerInner {
    hub_dir: PathBuf,
    channel: FeishuManagerChannelDeps,
    on_status_change: StatusChangeCallback,
    start_channel: FeishuChannelStarter,
    read_env: EnvConfigReader,
    state: StdMutex<ManagerState>,
    reload_lock: AsyncMutex<()>,
}

/// Owns the Feishu bot lifecycle inside the Hub (Send + Sync + Clone).
#[derive(Clone)]
pub struct FeishuChannelManager {
    inner: Arc<FeishuChannelManagerInner>,
}

impl FeishuChannelManager {
    pub fn new(options: FeishuChannelManagerOptions) -> Self {
        let hub_dir = options.hub_dir.unwrap_or_else(resolve_hub_dir);
        let start_channel: FeishuChannelStarter = options.start_channel.unwrap_or_else(|| {
            Arc::new(|cfg, deps, callbacks| {
                Box::pin(async move {
                    let handle = start_feishu_channel(cfg, deps, callbacks).await?;
                    Ok(Arc::new(handle) as Arc<dyn ManagedFeishuChannel>)
                })
            })
        });
        let read_env: EnvConfigReader = options
            .read_env
            .unwrap_or_else(|| Arc::new(read_feishu_env_config));
        Self {
            inner: Arc::new(FeishuChannelManagerInner {
                hub_dir,
                channel: options.channel,
                on_status_change: options.on_status_change,
                start_channel,
                read_env,
                state: StdMutex::new(ManagerState {
                    handle: None,
                    generation: 0,
                    state: FeishuConnectionState::Disabled,
                    error: None,
                    connected_at: None,
                    stopped: false,
                    store: options.store,
                }),
                reload_lock: AsyncMutex::new(()),
            }),
        }
    }

    fn get_store(&self) -> ChannelStore {
        let mut st = self
            .inner
            .state
            .lock()
            .expect("feishu manager mutex poisoned");
        if let Some(store) = st.store.as_ref() {
            return store.clone();
        }
        let store = ChannelStore::from_path(feishu_channel_state_path_in_hub(&self.inner.hub_dir));
        st.store = Some(store.clone());
        store
    }

    fn env_config(&self) -> FeishuEnvConfig {
        (self.inner.read_env)()
    }

    fn env_managed(env: &FeishuEnvConfig) -> bool {
        !matches!(env, FeishuEnvConfig::None)
    }

    fn saved_config(&self) -> HubFeishuConfig {
        read_hub_config_in_hub(&self.inner.hub_dir)
            .feishu
            .unwrap_or_default()
    }

    fn resolve_default_project_id(&self) -> String {
        // Environment-managed setups never inherit saved settings from hub.json.
        if Self::env_managed(&self.env_config()) {
            return GENERAL_WORKSPACE_ID.to_string();
        }
        if let Some(configured) = self.saved_config().default_project_id
            && configured != GENERAL_WORKSPACE_ID
            && (self.inner.channel.projects)()
                .iter()
                .any(|p| p.id == configured)
        {
            return configured;
        }
        GENERAL_WORKSPACE_ID.to_string()
    }

    fn resolve_default_workspace(&self) -> ChannelWorkspace {
        let id = self.resolve_default_project_id();
        if id != GENERAL_WORKSPACE_ID
            && let Some(project) = (self.inner.channel.projects)()
                .into_iter()
                .find(|p| p.id == id)
        {
            return project;
        }
        self.inner.channel.general.clone()
    }

    fn list_visible_models(&self) -> Vec<crate::channels::workspace_backend::ChannelModelOption> {
        if let Some(ref f) = self.inner.channel.list_models {
            return f();
        }
        let Some(ref harnesses_fn) = self.inner.channel.harnesses_snapshot else {
            return Vec::new();
        };
        let harnesses = harnesses_fn();
        let hub_cfg = read_hub_config_in_hub(&self.inner.hub_dir);
        visible_models_from_harnesses(&harnesses, hub_cfg.model_visibility.as_ref())
    }

    fn set_state(&self, next: FeishuConnectionState, next_error: Option<String>) {
        let changed = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("feishu manager mutex poisoned");
            if st.state == next && st.error == next_error {
                false
            } else {
                st.state = next;
                st.error = next_error;
                st.connected_at = match next {
                    FeishuConnectionState::Connected => Some(now_millis()),
                    FeishuConnectionState::Reconnecting => st.connected_at,
                    _ => None,
                };
                true
            }
        };
        if changed {
            (self.inner.on_status_change)();
        }
    }

    fn resolve_config(&self) -> (Option<FeishuConfig>, FeishuConnectionState, Option<String>) {
        match self.env_config() {
            FeishuEnvConfig::Ok(cfg) => (Some(cfg), FeishuConnectionState::Disabled, None),
            // Never fall back to saved settings when the environment claims ownership but is broken.
            FeishuEnvConfig::Invalid { error } => {
                (None, FeishuConnectionState::Failed, Some(error))
            }
            FeishuEnvConfig::None => {
                let saved = self.saved_config();
                if saved.enabled != Some(true) {
                    return (None, FeishuConnectionState::Disabled, None);
                }
                let secret = read_feishu_secret_in_hub(&self.inner.hub_dir);
                match (saved.app_id, saved.open_id, secret) {
                    (Some(app_id), Some(open_id), Some(app_secret)) => (
                        Some(FeishuConfig {
                            app_id,
                            app_secret,
                            open_id,
                        }),
                        FeishuConnectionState::Disabled,
                        None,
                    ),
                    _ => (None, FeishuConnectionState::Incomplete, None),
                }
            }
        }
    }

    async fn restart_locked(&self) {
        let (current_gen, old_handle, stopped) = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("feishu manager mutex poisoned");
            st.generation = st.generation.wrapping_add(1);
            let gen_id = st.generation;
            let prev = st.handle.take();
            (gen_id, prev, st.stopped)
        };
        if let Some(prev) = old_handle {
            prev.stop();
        }
        if stopped {
            return;
        }

        let (config, idle, config_error) = self.resolve_config();
        let Some(config) = config else {
            if let Some(ref err) = config_error {
                tracing::warn!("飞书机器人未启动：{err}");
            }
            let effective_err = config_error.or_else(|| {
                (idle == FeishuConnectionState::Incomplete)
                    .then(|| "已启用，但 App ID、App Secret 或 open_id 尚未填写完整".to_string())
            });
            self.set_state(idle, effective_err);
            return;
        };

        self.set_state(FeishuConnectionState::Connecting, None);

        let mgr_ready = self.clone();
        let on_ready = Arc::new(move || {
            let active = {
                let st = mgr_ready
                    .inner
                    .state
                    .lock()
                    .expect("feishu manager mutex poisoned");
                st.generation == current_gen && !st.stopped
            };
            if active {
                mgr_ready.set_state(FeishuConnectionState::Connected, None);
            }
        });

        let mgr_reconn = self.clone();
        let on_reconnecting = Arc::new(move || {
            let active = {
                let st = mgr_reconn
                    .inner
                    .state
                    .lock()
                    .expect("feishu manager mutex poisoned");
                st.generation == current_gen && !st.stopped
            };
            if active {
                mgr_reconn.set_state(FeishuConnectionState::Reconnecting, None);
            }
        });

        let mgr_err = self.clone();
        let on_error = Arc::new(move || {
            let active = {
                let st = mgr_err
                    .inner
                    .state
                    .lock()
                    .expect("feishu manager mutex poisoned");
                st.generation == current_gen && !st.stopped
            };
            if active {
                mgr_err.set_state(
                    FeishuConnectionState::Failed,
                    Some("连接失败，请检查 App ID、App Secret 和网络".to_string()),
                );
            }
        });

        let mgr_default_ws = self.clone();
        let mgr_models = self.clone();
        let hub_dir_url = self.inner.hub_dir.clone();
        let status_cb = Arc::clone(&self.inner.on_status_change);

        let deps = StartFeishuChannelDeps {
            general: self.inner.channel.general.clone(),
            projects: Arc::clone(&self.inner.channel.projects),
            default_workspace: Some(Arc::new(move || mgr_default_ws.resolve_default_workspace())),
            list_models: Some(Arc::new(move || mgr_models.list_visible_models())),
            backend: Arc::clone(&self.inner.channel.backend),
            store: Some(self.get_store()),
            build_task_url: Some(Arc::new(move |project_id, task_id| {
                let base_url = read_hub_config_in_hub(&hub_dir_url)
                    .notifications
                    .and_then(|n| n.public_base_url);
                build_task_deep_link(base_url.as_deref(), Some(project_id), task_id)
            })),
            progress_throttle_ms: self.inner.channel.progress_throttle_ms,
            on_task_updated: Arc::clone(&self.inner.channel.on_task_updated),
            on_focus_change: Some(status_cb),
        };

        let callbacks = FeishuConnectionCallbacks {
            on_ready: Some(on_ready),
            on_reconnecting: Some(on_reconnecting),
            on_error: Some(on_error),
        };

        match (self.inner.start_channel)(config, deps, callbacks).await {
            Ok(next_handle) => {
                let stale = {
                    let mut st = self
                        .inner
                        .state
                        .lock()
                        .expect("feishu manager mutex poisoned");
                    if st.generation != current_gen || st.stopped {
                        true
                    } else {
                        st.handle = Some(Arc::clone(&next_handle));
                        false
                    }
                };
                if stale {
                    next_handle.stop();
                }
            }
            Err(_) => {
                let still_current = {
                    let st = self
                        .inner
                        .state
                        .lock()
                        .expect("feishu manager mutex poisoned");
                    st.generation == current_gen
                };
                if still_current {
                    self.set_state(
                        FeishuConnectionState::Failed,
                        Some("飞书机器人初始化失败".to_string()),
                    );
                }
            }
        }
    }

    async fn reload(&self) {
        let _guard = self.inner.reload_lock.lock().await;
        self.restart_locked().await;
    }

    fn focus_view(&self) -> Option<FeishuFocusView> {
        let channel_state = self.get_store().state_snapshot();
        let focus = channel_state.focus?;
        let focus_node = normalize_task_ref_node_id(focus.node_id.as_deref());
        let mut all_ws = vec![self.inner.channel.general.clone()];
        all_ws.extend((self.inner.channel.projects)());
        let workspace = all_ws.into_iter().find(|ws| {
            normalize_task_ref_node_id(ws.node_id.as_deref()) == focus_node && ws.root == focus.root
        })?;
        let mut title = channel_state
            .focus_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&focus.task_id)
            .to_string();
        if focus_node == "local"
            && let Ok(Some(task_state)) =
                read_task_state_or_null(std::path::Path::new(&focus.root), &focus.task_id)
            && !task_state.title.trim().is_empty()
        {
            title = task_state.title;
        }
        Some(FeishuFocusView {
            project_id: workspace.id,
            task_id: focus.task_id,
            title,
            node_id: (focus_node != "local").then(|| focus_node.to_string()),
            node_name: (focus_node != "local")
                .then_some(workspace.node_name)
                .flatten(),
        })
    }

    /// Starts (or reloads) the Feishu channel based on current env/saved config.
    pub async fn start(&self) {
        self.reload().await;
    }

    pub fn get_settings(&self) -> FeishuSettingsView {
        let env = self.env_config();
        let (state, error, connected_at) = {
            let st = self
                .inner
                .state
                .lock()
                .expect("feishu manager mutex poisoned");
            (st.state, st.error.clone(), st.connected_at)
        };
        if Self::env_managed(&env) {
            let config = match &env {
                FeishuEnvConfig::Ok(c) => Some(c),
                _ => None,
            };
            let app_id = config
                .map(|c| c.app_id.clone())
                .or_else(|| {
                    std::env::var("MANGOSTEEN_FEISHU_APP_ID")
                        .ok()
                        .map(|s| s.trim().to_string())
                })
                .unwrap_or_default();
            let open_id = config
                .map(|c| c.open_id.clone())
                .or_else(|| {
                    std::env::var("MANGOSTEEN_FEISHU_OPEN_ID")
                        .ok()
                        .map(|s| s.trim().to_string())
                })
                .unwrap_or_default();
            return FeishuSettingsView {
                source: FeishuConfigSource::Env,
                enabled: true,
                app_id,
                open_id,
                default_project_id: GENERAL_WORKSPACE_ID.to_string(),
                secret_set: config.is_some(),
                state,
                error,
                connected_at,
                focus: self.focus_view(),
            };
        }
        let saved = self.saved_config();
        FeishuSettingsView {
            source: FeishuConfigSource::Settings,
            enabled: saved.enabled.unwrap_or(false),
            app_id: saved.app_id.unwrap_or_default(),
            open_id: saved.open_id.unwrap_or_default(),
            default_project_id: self.resolve_default_project_id(),
            secret_set: read_feishu_secret_in_hub(&self.inner.hub_dir).is_some(),
            state,
            error,
            connected_at,
            focus: self.focus_view(),
        }
    }

    pub async fn update(
        &self,
        input: FeishuSettingsUpdate,
    ) -> MangosteenResult<FeishuSettingsView> {
        if Self::env_managed(&self.env_config()) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                "飞书机器人当前由环境变量 MANGOSTEEN_FEISHU_* 管理，请先移除环境变量",
            ));
        }
        let saved = self.saved_config();
        let pick = |value: Option<String>, fallback: Option<String>| -> Option<String> {
            match value {
                None => fallback,
                Some(v) => {
                    let trimmed = v.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_string())
                }
            }
        };
        let registered_ids: HashSet<String> = (self.inner.channel.projects)()
            .into_iter()
            .map(|p| p.id)
            .collect();
        let mut default_project_id: Option<String> = None;
        if let Some(requested_raw) = input.default_project_id {
            let requested = requested_raw.trim();
            if !requested.is_empty() && requested != GENERAL_WORKSPACE_ID {
                if !registered_ids.contains(requested) {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "默认工作空间不存在，请选择有效项目或通用会话",
                    ));
                }
                default_project_id = Some(requested.to_string());
            }
        } else if let Some(saved_default) = saved.default_project_id.as_deref()
            && saved_default != GENERAL_WORKSPACE_ID
            && registered_ids.contains(saved_default)
        {
            // Silently drop a stale saved project ID when updating unrelated fields.
            default_project_id = Some(saved_default.to_string());
        }

        let next_enabled = input.enabled.unwrap_or(saved.enabled.unwrap_or(false));
        let next = HubFeishuConfig {
            enabled: Some(next_enabled),
            app_id: pick(input.app_id, saved.app_id.clone()),
            open_id: pick(input.open_id, saved.open_id.clone()),
            default_project_id,
        };
        if let Some(app_id) = next.app_id.as_deref()
            && !is_valid_feishu_app_id(app_id)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "App ID 格式不正确，应以 cli_ 开头",
            ));
        }
        if let Some(open_id) = next.open_id.as_deref()
            && !is_valid_feishu_open_id(open_id)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "open_id 格式不正确，应以 ou_ 开头",
            ));
        }
        let secret = input
            .app_secret
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if !secret.is_empty() && (secret.len() > 256 || secret.chars().any(char::is_whitespace)) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "App Secret 格式不正确",
            ));
        }
        let clear_secret = input.clear_secret == Some(true);
        let will_have_secret = if !secret.is_empty() {
            true
        } else if clear_secret {
            false
        } else {
            read_feishu_secret_in_hub(&self.inner.hub_dir).is_some()
        };
        if next_enabled && (next.app_id.is_none() || next.open_id.is_none() || !will_have_secret) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "启用前请填写 App ID、App Secret 和 open_id",
            ));
        }

        let connection_changed = saved.enabled.unwrap_or(false) != next_enabled
            || saved.app_id != next.app_id
            || saved.open_id != next.open_id
            || !secret.is_empty()
            || clear_secret;
        let (cur_state, has_handle) = {
            let st = self
                .inner
                .state
                .lock()
                .expect("feishu manager mutex poisoned");
            (st.state, st.handle.is_some())
        };
        let should_reload = connection_changed
            || (next_enabled
                && (cur_state == FeishuConnectionState::Failed
                    || cur_state == FeishuConnectionState::Incomplete
                    || !has_handle));

        // Validate everything before writing anything.
        if !secret.is_empty() {
            write_feishu_secret_in_hub(&self.inner.hub_dir, &secret)?;
        } else if clear_secret {
            clear_feishu_secret_in_hub(&self.inner.hub_dir);
        }
        update_hub_feishu_config_in_hub(&self.inner.hub_dir, &next)?;
        if should_reload {
            self.reload().await;
        } else {
            (self.inner.on_status_change)();
        }
        Ok(self.get_settings())
    }

    pub async fn send_test(&self) -> MangosteenResult<()> {
        let handle = {
            let st = self
                .inner
                .state
                .lock()
                .expect("feishu manager mutex poisoned");
            st.handle.clone()
        };
        let Some(handle) = handle else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "飞书机器人未启用，请先保存并启用",
            ));
        };
        handle.send_text(TEST_MESSAGE).await.map_err(|err| {
            let suffix = match err.code {
                Some(code) => format!("，飞书错误码 {code}"),
                None => "，请检查网络和凭证".to_string(),
            };
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("测试消息发送失败{suffix}"),
            )
        })
    }

    /// Pushes alerts that bypass executor events (PR watcher). No-op while disconnected.
    pub fn notify_attention(&self, event: ChannelAttentionEvent) {
        let handle = {
            let st = self
                .inner
                .state
                .lock()
                .expect("feishu manager mutex poisoned");
            st.handle.clone()
        };
        if let Some(h) = handle {
            h.notify_attention(event);
        }
    }

    /// Clears the focus only if it still points at `expected_task_id`, so a stale view
    /// cannot clear another task.
    pub fn clear_focus(&self, expected_task_id: Option<&str>) -> MangosteenResult<()> {
        let store = self.get_store();
        let current = store.state_snapshot().focus;
        if let Some(expected) = expected_task_id
            && current.as_ref().map(|f| f.task_id.as_str()) != Some(expected)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                "手机端当前任务已变化，请刷新后重试",
            ));
        }
        store.set_focus(None, None, None);
        store.save();
        (self.inner.on_status_change)();
        Ok(())
    }

    pub fn stop(&self) {
        let old_handle = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("feishu manager mutex poisoned");
            st.stopped = true;
            st.generation = st.generation.wrapping_add(1);
            st.handle.take()
        };
        if let Some(h) = old_handle {
            h.stop();
        }
    }
}
