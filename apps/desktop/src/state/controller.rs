//! Shared `Arc`-backed Tokio desktop application state controller (`DesktopAppController`).
//!
//! 100% headlessly testable under `--no-default-features`! Owns:
//! - Zero-hop in-process local Hub ([`LocalHubStack`] -> `LocalInProcessTransport`, `FeishuChannelManager`, `AutomationService`)
//! - Multi-device `ConnectionRegistry` & `SshTunnelManager`
//! - Persistent SQLite `ClientCacheStore` (WAL cache + per-task drafts + sync cursors)
//! - 60Hz `CoalescedStreamHandle` & `StreamStateReducer`
//! - `DesktopConfig` (`profiles.json`), `OobStateSnapshot`, `BroadcastEventSink`, `SecretStore`
//! - Full navigation, inline diff comments, last-model/last-branch memory, global search index,
//!   and reactive `subscribe_ui_changes()` notifications for GPUI views.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_client::app_settings::{
    AppSyncReport, DesktopAppPreferencesView, DesktopMcpListResponse, UpdateAppPreferencesInput,
    UpdateAppPreferencesResponse, UpsertDesktopMcpServerInput, apply_preferences_update,
    build_app_preferences_view, delete_desktop_mcp, load_desktop_mcp, sanitize_mcp_server,
    save_desktop_mcp, upsert_desktop_mcp,
};
use mgs_client::deeplink::{
    DeepLinkResolution, DeepLinkSourceSnapshot, DeeplinkNotice, parse_mangosteen_deeplink,
    resolve_deeplink,
};
use mgs_client::editors::{
    EditorEnvironmentInfo, OpenInEditorRequest, detect_installed_editors, detect_wsl_distros,
    launch_in_editor, launch_in_file_manager, launch_in_terminal,
};
use mgs_client::events::{BroadcastEventSink, ClientEvent, ClientEventSink, OobStateSnapshot};
use mgs_client::hub_watcher::{
    HubWatcherContext, should_refresh_for_ws_event, spawn_joined_watchers, spawn_profile_watcher,
};
use mgs_client::profiles::{
    DEFAULT_LOCAL_HUB_ID, DesktopConfig, HubProfile, ProfileMetadataPatch, default_local_hub_port,
    default_local_profile_kind, default_local_profile_name, delete_profile, desktop_config_dir,
    is_local_host_profile_kind, load_config, save_config, upsert_profile_with_meta,
};
use mgs_client::provisioner::{
    DesktopEnvironmentInfo, ProvisionResult, SshTunnelManager, WslKeepaliveStatus,
    bundled_seed_binary_path, detect_environment, provision_local_mac_hub, provision_ssh_hub,
    provision_wsl_hub, sync_local_bundled_seed_on_startup,
};
use mgs_client::registry::{
    ConnectionRegistry, ConnectionStatus, SourceOnlineUpdate, WorkspaceSnapshot,
    compute_deduplicated_badge_count, compute_deduplicated_running_count,
    parse_source_snapshot_payload,
};
use mgs_client::store::{CachedProjectRecord, CachedTaskRecord, ClientCacheStore};
use mgs_client::stream::{
    CoalescedStreamHandle, DeltaKind, LiveRunInfo, PipelinePhaseEvent, PipelinePhaseName,
    RunEndedInput, RunExecutionPhase, StreamEvent, StreamStateReducer,
};
use mgs_client::transport::{
    HubTransport, RemoteHttpWsTransport, TransportError, TransportEvent, TransportResult,
};
use mgs_core::attachments::{StageUploadInput, stage_upload_in_hub};
use mgs_core::node_export::{NodeExportConfigInput, write_node_export_config};
use mgs_hub::channels::{FeishuSettingsUpdate, FeishuSettingsView};
use mgs_hub::executor::HubExecutor;
use mgs_protocol::runs::{PendingElicitationItem, RunTerminalStatus, RunTraceEvent, RunWorkerMode};
use mgs_protocol::{
    AttachmentMeta, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_TOTAL_BYTES, MAX_ATTACHMENTS_PER_ITEM,
};
use serde_json::{Value, json};
use tokio::sync::{broadcast, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::platform::hotkey::HotkeyEvent;
use crate::platform::keychain::{OsKeychainStore, SecretStore};
use crate::platform::single_instance::SingleInstanceActivation;
use crate::platform::tray::{TrayAction, TrayMenuModel, TrayProfileItem};
use crate::theme::{LayoutMetrics, MangosteenThemeMode, MotionPreference};

use super::local_hub::{LocalHubOptions, LocalHubStack};
use super::types::{
    ActiveView, AnswerElicitationRequest, ComposerDraft, ConsultTaskRequest, CreateTaskRequest,
    DesktopUiChange, DesktopUiSnapshot, DiffReviewComment, HubProfileView, LastBranchChoice,
    LastModelChoice, NavigationState, PlanQuoteDraft, PreviewContextChip, PreviewContextKind,
    PreviewSubMode, RewindExecuteRequest, RightPanelTab, SaveProfileInput, SearchResultItem,
    SendTurnRequest, SettingsSection, TaskFilter, TaskPreviewStatusSummary, UpdateTaskMetaRequest,
};

/// Resolves the app bundle resource directory containing optional `seed/mgs-seed` binaries:
/// - macOS `.app`: `<exe>/../Resources`
/// - Windows/Linux portable layout: `<exe_dir>` or `<exe_dir>/resources`
fn resolve_bundled_resource_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?;
    let mut candidates = Vec::new();
    if let Some(contents_dir) = exe_dir.parent() {
        candidates.push(contents_dir.join("Resources"));
    }
    candidates.push(exe_dir.to_path_buf());
    candidates.push(exe_dir.join("resources"));
    candidates
        .into_iter()
        .find(|dir| bundled_seed_binary_path(dir).is_some())
}

fn now_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn now_ms_u64() -> u64 {
    now_ms_i64().max(0) as u64
}

fn encode_query(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

fn encode_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn with_project_query(base_path: &str, project_id: &str) -> String {
    let sep = if base_path.contains('?') { '&' } else { '?' };
    format!("{base_path}{sep}project={}", encode_query(project_id))
}

/// Startup configuration for [`DesktopAppController`].
#[derive(Clone)]
pub struct DesktopControllerOptions {
    pub config_dir: PathBuf,
    pub hub_dir: Option<PathBuf>,
    pub default_root: PathBuf,
    pub cache_db_path: Option<PathBuf>,
    pub in_memory_cache: bool,
    pub secret_store: Option<Arc<dyn SecretStore>>,
    pub executor: Option<HubExecutor>,
    pub start_remote_watchers: bool,
    pub start_feishu: bool,
    pub start_automations: bool,
}

impl Default for DesktopControllerOptions {
    fn default() -> Self {
        let config_dir = desktop_config_dir();
        let default_root = std::env::current_dir().unwrap_or_else(|_| config_dir.clone());
        Self {
            config_dir,
            hub_dir: None,
            default_root,
            cache_db_path: None,
            in_memory_cache: false,
            secret_store: None,
            executor: None,
            start_remote_watchers: true,
            start_feishu: true,
            start_automations: true,
        }
    }
}

impl DesktopControllerOptions {
    /// Convenience options for isolated headless integration tests.
    pub fn for_test(
        config_dir: impl Into<PathBuf>,
        hub_dir: impl Into<PathBuf>,
        default_root: impl Into<PathBuf>,
        secret_store: Arc<dyn SecretStore>,
    ) -> Self {
        let cfg = config_dir.into();
        Self {
            cache_db_path: Some(cfg.join("cache.sqlite")),
            config_dir: cfg,
            hub_dir: Some(hub_dir.into()),
            default_root: default_root.into(),
            in_memory_cache: false,
            secret_store: Some(secret_store),
            executor: None,
            start_remote_watchers: false,
            start_feishu: false,
            start_automations: true,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct DeviceOpState {
    pub busy: bool,
    pub status: Option<String>,
    pub error: Option<String>,
    pub logs: Vec<String>,
}

#[derive(Default)]
struct DesktopUiStateInner {
    navigation: NavigationState,
    preview_sub_mode: PreviewSubMode,
    theme_mode: MangosteenThemeMode,
    motion_preference: MotionPreference,
    oob_state: OobStateSnapshot,
    pending_deeplink_notice: Option<DeeplinkNotice>,
    pending_code_dialog: Option<String>,
    last_model_by_project: HashMap<(String, String), LastModelChoice>,
    last_branch_by_project: HashMap<(String, String), LastBranchChoice>,
    diff_comments_by_task: HashMap<(String, String, String), Vec<DiffReviewComment>>,
    preview_contexts_by_task: HashMap<(String, String, String), Vec<PreviewContextChip>>,
    preview_status_by_task: HashMap<(String, String, String), TaskPreviewStatusSummary>,
    device_ops: HashMap<String, DeviceOpState>,
    last_stream_flush_ms: i64,
}

type CachedRemoteTransport = (String, Option<String>, Arc<RemoteHttpWsTransport>);

struct DesktopAppControllerInner {
    config_dir: PathBuf,
    local_profile_id: String,
    local_hub: LocalHubStack,
    config: Arc<Mutex<DesktopConfig>>,
    registry: Arc<ConnectionRegistry>,
    ssh_tunnel: Arc<SshTunnelManager>,
    cache_store: Arc<ClientCacheStore>,
    stream_reducer: Arc<RwLock<StreamStateReducer>>,
    stream_handle: CoalescedStreamHandle,
    event_sink: BroadcastEventSink,
    secrets: Arc<dyn SecretStore>,
    remote_transports: Mutex<HashMap<String, CachedRemoteTransport>>,
    last_badge_pair: Mutex<(usize, usize)>,
    ui_state: RwLock<DesktopUiStateInner>,
    revision: AtomicU64,
    nav_revision: AtomicU64,
    workspace_revision: AtomicU64,
    stream_revision: AtomicU64,
    elicitation_revision: AtomicU64,
    ui_watch_tx: watch::Sender<u64>,
    nav_watch_tx: watch::Sender<u64>,
    workspace_watch_tx: watch::Sender<u64>,
    stream_watch_tx: watch::Sender<u64>,
    elicitation_watch_tx: watch::Sender<u64>,
    ui_broadcast_tx: broadcast::Sender<DesktopUiChange>,
    cancel: CancellationToken,
}

/// Primary `Arc`-shared application controller for Mangosteen GPUI Desktop.
#[derive(Clone)]
pub struct DesktopAppController {
    inner: Arc<DesktopAppControllerInner>,
}

impl DesktopAppController {
    /// Boots the in-process zero-hop local Hub, initializes SQLite cache & 60Hz stream coalescing,
    /// loads `profiles.json`, binds the local runtime profile, and starts background event pumps.
    pub async fn start(options: DesktopControllerOptions) -> Result<Self, String> {
        std::fs::create_dir_all(&options.config_dir)
            .map_err(|e| format!("创建桌面配置目录失败: {e}"))?;

        let local_hub = LocalHubStack::boot(LocalHubOptions {
            default_root: options.default_root.clone(),
            hub_dir: options.hub_dir.clone(),
            runtime_id: None,
            executor: options.executor.clone(),
            start_automations: options.start_automations,
        })
        .map_err(|e| format!("启动本机内嵌 Hub 失败: {e}"))?;

        let cache_store = if options.in_memory_cache {
            ClientCacheStore::open_in_memory()
        } else {
            let db_path = options
                .cache_db_path
                .clone()
                .unwrap_or_else(|| options.config_dir.join("cache.sqlite"));
            ClientCacheStore::open(db_path)
        }
        .map_err(|e| format!("初始化 SQLite 客户端缓存失败: {e}"))?;

        let mut cfg = load_config(&options.config_dir);
        let local_runtime_id = local_hub.runtime_id().to_string();
        let local_profile_id = ensure_local_in_process_profile(&mut cfg, &local_runtime_id);
        let _ = save_config(&options.config_dir, &cfg);

        let secrets: Arc<dyn SecretStore> = options
            .secret_store
            .unwrap_or_else(|| Arc::new(OsKeychainStore));

        let event_sink = BroadcastEventSink::with_default_capacity();
        let stream_reducer = Arc::new(RwLock::new(StreamStateReducer::new()));
        let stream_handle = {
            let hub_handle = local_hub
                .hub_runtime_handle()
                .ok_or_else(|| "本机内嵌 Hub 运行时未就绪".to_string())?;
            let _enter = hub_handle.enter();
            CoalescedStreamHandle::spawn_60hz(
                Arc::clone(&stream_reducer),
                event_sink.clone().into_shared(),
            )
        };

        let registry = Arc::new(ConnectionRegistry::new());
        let ssh_tunnel = Arc::new(SshTunnelManager::new());

        let (ui_watch_tx, _ui_watch_rx) = watch::channel(1u64);
        let (nav_watch_tx, _nav_watch_rx) = watch::channel(1u64);
        let (workspace_watch_tx, _workspace_watch_rx) = watch::channel(1u64);
        let (stream_watch_tx, _stream_watch_rx) = watch::channel(1u64);
        let (elicitation_watch_tx, _elicitation_watch_rx) = watch::channel(1u64);
        let (ui_broadcast_tx, _ui_broadcast_rx) = broadcast::channel(512);

        let persisted_theme_mode = match cfg.theme_mode.as_deref() {
            Some("light") => MangosteenThemeMode::Light,
            Some("dark") => MangosteenThemeMode::Dark,
            _ => MangosteenThemeMode::System,
        };
        let persisted_motion = match cfg.motion_preference.as_deref() {
            Some("reduced") => MotionPreference::Reduced,
            _ => MotionPreference::Full,
        };
        let persisted_sidebar_w = cfg
            .sidebar_width
            .map(|w| LayoutMetrics::MANGOSTEEN.clamp_sidebar_width(w as f32))
            .unwrap_or(LayoutMetrics::MANGOSTEEN.sidebar_default_width);
        let persisted_right_w = cfg
            .right_panel_width
            .map(|w| (w as f32).clamp(LayoutMetrics::MANGOSTEEN.right_panel_min_width, 880.0))
            .unwrap_or(480.0);

        let initial_nav = NavigationState {
            selected_profile_id: cfg
                .active_profile_id
                .clone()
                .or_else(|| Some(local_profile_id.clone())),
            sidebar_width: persisted_sidebar_w,
            right_panel_width: persisted_right_w,
            ..NavigationState::default()
        };

        let controller = Self {
            inner: Arc::new(DesktopAppControllerInner {
                config_dir: options.config_dir,
                local_profile_id: local_profile_id.clone(),
                local_hub,
                config: Arc::new(Mutex::new(cfg)),
                registry,
                ssh_tunnel,
                cache_store: Arc::new(cache_store),
                stream_reducer,
                stream_handle,
                event_sink,
                secrets,
                remote_transports: Mutex::new(HashMap::new()),
                last_badge_pair: Mutex::new((0, 0)),
                ui_state: RwLock::new(DesktopUiStateInner {
                    navigation: initial_nav,
                    theme_mode: persisted_theme_mode,
                    motion_preference: persisted_motion,
                    oob_state: OobStateSnapshot {
                        state: "ready".to_string(),
                        message: None,
                    },
                    ..DesktopUiStateInner::default()
                }),
                revision: AtomicU64::new(1),
                nav_revision: AtomicU64::new(1),
                workspace_revision: AtomicU64::new(1),
                stream_revision: AtomicU64::new(1),
                elicitation_revision: AtomicU64::new(1),
                ui_watch_tx,
                nav_watch_tx,
                workspace_watch_tx,
                stream_watch_tx,
                elicitation_watch_tx,
                ui_broadcast_tx,
                cancel: CancellationToken::new(),
            }),
        };

        // Immediately hydrate the local in-process profile snapshot (zero network hop).
        controller.refresh_local_snapshot().await?;
        controller.spawn_local_event_pump().await;
        controller.spawn_client_event_bridge();

        if options.start_feishu {
            let feishu = controller.inner.local_hub.feishu().clone();
            controller.inner.local_hub.spawn_on_hub(async move {
                feishu.start().await;
            });
        }

        if options.start_remote_watchers {
            controller.start_remote_joined_watchers();

            // Synchronize desktop-bundled `mgs-seed` binary in the background so local CLI &
            // WSL/SSH provisioning stay up to date after desktop app upgrades.
            let res_dir = resolve_bundled_resource_dir();
            if res_dir.is_some() {
                let local_port = default_local_hub_port();
                let bearer = controller.inner.secrets.load_hub_password(
                    &controller.inner.config_dir,
                    &controller.inner.local_profile_id,
                );
                controller.inner.local_hub.spawn_on_hub(async move {
                    let synced = sync_local_bundled_seed_on_startup(
                        res_dir.as_deref(),
                        local_port,
                        bearer.as_deref(),
                    )
                    .await;
                    if synced {
                        tracing::info!("Synchronized bundled mgs-seed runtime binary on launch");
                    }
                });
            }
        }

        Ok(controller)
    }

    /// Re-runs in-process local OOB bootstrap (zero external Bun binary / seed needed) and
    /// refreshes the local workspace snapshot.
    pub async fn bootstrap_local_oob(&self) -> Result<OobStateSnapshot, String> {
        self.set_oob_state("bootstrapping", Some("正在初始化本机内嵌 Mangosteen 服务…"));
        match self.refresh_local_snapshot().await {
            Ok(()) => {
                let snap = self.set_oob_state("ready", None);
                Ok(snap)
            }
            Err(err) => {
                let snap = self.set_oob_state("error", Some(&err));
                Err(format!("{}: {err}", snap.state))
            }
        }
    }

    fn set_oob_state(&self, state: &str, message: Option<&str>) -> OobStateSnapshot {
        let snap = OobStateSnapshot {
            state: state.to_string(),
            message: message.map(ToString::to_string),
        };
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.oob_state = snap.clone();
        }
        self.inner
            .event_sink
            .emit_oob_state(&snap.state, snap.message.clone());
        self.notify_ui_changed("oob_state");
        snap
    }

    /// Gracefully stops background event pumps, remote watchers, SSH tunnels, 60Hz stream
    /// coalescer, Feishu channel, automations, previews, terminals, and local Hub executor.
    pub async fn shutdown(&self) {
        self.inner.cancel.cancel();
        self.inner.registry.stop_all_watchers();
        self.inner.ssh_tunnel.stop_all();
        let stream_handle = self.inner.stream_handle.clone();
        let _ = self
            .inner
            .local_hub
            .run_on_hub(async move {
                let _ = stream_handle.shutdown().await;
            })
            .await;
        self.inner.local_hub.shutdown().await;
    }

    // -------------------------------------------------------------------------
    // Core Accessors & Reactive Subscriptions
    // -------------------------------------------------------------------------

    #[must_use]
    pub fn config_dir(&self) -> &Path {
        &self.inner.config_dir
    }

    #[must_use]
    pub fn local_profile_id(&self) -> &str {
        &self.inner.local_profile_id
    }

    #[must_use]
    pub fn local_runtime_id(&self) -> &str {
        self.inner.local_hub.runtime_id()
    }

    #[must_use]
    pub fn local_hub(&self) -> &LocalHubStack {
        &self.inner.local_hub
    }

    #[must_use]
    pub fn cache_store(&self) -> &Arc<ClientCacheStore> {
        &self.inner.cache_store
    }

    #[must_use]
    pub fn registry(&self) -> &Arc<ConnectionRegistry> {
        &self.inner.registry
    }

    #[must_use]
    pub fn ssh_tunnel(&self) -> &Arc<SshTunnelManager> {
        &self.inner.ssh_tunnel
    }

    #[must_use]
    pub fn stream_reducer(&self) -> &Arc<RwLock<StreamStateReducer>> {
        &self.inner.stream_reducer
    }

    #[must_use]
    pub fn stream_handle(&self) -> &CoalescedStreamHandle {
        &self.inner.stream_handle
    }

    #[must_use]
    pub fn event_sink(&self) -> &BroadcastEventSink {
        &self.inner.event_sink
    }

    #[must_use]
    pub fn secrets(&self) -> &Arc<dyn SecretStore> {
        &self.inner.secrets
    }

    /// Watch receiver bumped on every UI state change or 60Hz stream flush (legacy union channel).
    #[must_use]
    pub fn subscribe_ui_changes(&self) -> watch::Receiver<u64> {
        self.inner.ui_watch_tx.subscribe()
    }

    /// Domain-isolated watch receiver for navigation, selection, panel visibility, theme/motion,
    /// modals, and OOB state. NEVER bumped by 60Hz streaming deltas.
    #[must_use]
    pub fn subscribe_nav_changes(&self) -> watch::Receiver<u64> {
        self.inner.nav_watch_tx.subscribe()
    }

    /// Domain-isolated watch receiver for workspace task/project index, profiles, badges,
    /// connection status, and run start/stop flips. NEVER bumped by 60Hz streaming text deltas.
    #[must_use]
    pub fn subscribe_workspace_changes(&self) -> watch::Receiver<u64> {
        self.inner.workspace_watch_tx.subscribe()
    }

    /// Domain-isolated watch receiver for 60Hz coalesced stream flushes (consumed ONLY by
    /// `ChatStageView` / active feed tail).
    #[must_use]
    pub fn subscribe_stream_changes(&self) -> watch::Receiver<u64> {
        self.inner.stream_watch_tx.subscribe()
    }

    /// Domain-isolated watch receiver for pending elicitation / approval queue updates.
    #[must_use]
    pub fn subscribe_elicitation_changes(&self) -> watch::Receiver<u64> {
        self.inner.elicitation_watch_tx.subscribe()
    }

    /// Lightweight O(1) projection of navigation state (zero workspace registry cloning).
    #[must_use]
    pub fn navigation_snapshot(&self) -> NavigationState {
        self.inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .navigation
            .clone()
    }

    /// Lightweight O(1) projection of active theme mode and motion preference.
    #[must_use]
    pub fn theme_and_motion(&self) -> (MangosteenThemeMode, MotionPreference) {
        let ui = self
            .inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner());
        (ui.theme_mode, ui.motion_preference)
    }

    /// Lightweight O(1) projection of the currently selected `(profile_id, project_id, task_id)`.
    #[must_use]
    pub fn active_task_key(&self) -> Option<(Option<String>, String, String)> {
        let nav = self.navigation_snapshot();
        let project_id = nav.selected_project_id?;
        let task_id = nav.selected_task_id?;
        Some((nav.selected_profile_id, project_id, task_id))
    }

    /// Broadcast receiver delivering typed UI change / stream batch / window command events.
    #[must_use]
    pub fn subscribe_ui_events(&self) -> broadcast::Receiver<DesktopUiChange> {
        self.inner.ui_broadcast_tx.subscribe()
    }

    /// Broadcast receiver for raw `mgs-client` [`ClientEvent`] notifications.
    #[must_use]
    pub fn subscribe_client_events(&self) -> broadcast::Receiver<ClientEvent> {
        self.inner.event_sink.subscribe()
    }

    /// Returns a complete immutable snapshot for rendering Wave 5B GPUI views.
    #[must_use]
    pub fn ui_snapshot(&self) -> DesktopUiSnapshot {
        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let workspace = self.inner.registry.build_workspace_snapshot(&cfg);
        let profiles = self.build_profile_views(&cfg);
        let ui = self
            .inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner());
        DesktopUiSnapshot {
            revision: self.inner.revision.load(Ordering::SeqCst),
            navigation: ui.navigation.clone(),
            theme_mode: ui.theme_mode,
            motion_preference: ui.motion_preference,
            oob_state: ui.oob_state.clone(),
            active_profile_id: cfg.active_profile_id.clone(),
            default_general_profile_id: cfg.default_general_profile_id.clone(),
            local_profile_id: self.inner.local_profile_id.clone(),
            local_runtime_id: self.inner.local_hub.runtime_id().to_string(),
            profiles,
            badge_count: workspace.badge_count,
            workspace,
            pending_deeplink_notice: ui.pending_deeplink_notice.clone(),
            last_stream_flush_ms: ui.last_stream_flush_ms,
        }
    }

    #[must_use]
    pub fn badge_count(&self) -> u32 {
        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let sources = self.inner.registry.build_joined_source_snapshots(&cfg);
        compute_deduplicated_badge_count(&sources)
    }

    #[must_use]
    pub fn tray_menu_model(&self) -> TrayMenuModel {
        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let badge_count = self.badge_count();
        let profiles = cfg
            .profiles
            .iter()
            .map(|p| TrayProfileItem {
                id: p.id.clone(),
                name: p.name.clone(),
                is_active: cfg.active_profile_id.as_deref() == Some(p.id.as_str()),
                include_in_workspace: p.include_in_workspace,
            })
            .collect();
        TrayMenuModel {
            quick_bar_shortcut: cfg.quick_bar_shortcut,
            profiles,
            badge_count,
        }
    }

    fn notify_ui_changed(&self, reason: impl Into<String>) {
        let reason_str = reason.into();
        let rev = self.inner.revision.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.inner.ui_watch_tx.send(rev);

        let is_local_only = matches!(
            reason_str.as_str(),
            "draft_saved"
                | "draft_cleared"
                | "last_model"
                | "last_branch"
                | "preferred_editor"
                | "close_to_tray"
                | "default_model_target"
        );
        let is_nav_only = matches!(
            reason_str.as_str(),
            "active_view"
                | "open_workspace_home"
                | "open_settings"
                | "settings_section"
                | "open_automations"
                | "request_code_dialog"
                | "select_profile"
                | "select_project"
                | "select_task"
                | "right_panel_open"
                | "right_panel_tab"
                | "toggle_right_panel_tab"
                | "right_panel_width"
                | "sidebar_open"
                | "sidebar_width"
                | "task_filter"
                | "theme_mode"
                | "motion_preference"
                | "quick_bar_shortcut"
                | "search_dialog"
                | "quickbar"
                | "deeplink_routed"
                | "deeplink_notice_cleared"
                | "oob_state"
                | "diff_comment_added"
                | "diff_comment_removed"
                | "diff_comments_cleared"
                | "preview_sub_mode"
                | "preview_context_added"
                | "preview_context_removed"
                | "preview_contexts_cleared"
                | "preview_status_updated"
        );
        let touches_elicitation = matches!(
            reason_str.as_str(),
            "local_snapshot_refreshed"
                | "workspace_changed"
                | "select_task"
                | "select_project"
                | "select_profile"
                | "event_lagged"
        );

        if is_local_only {
            // Pure local persistence (e.g. composer keystroke autosave): never wake
            // nav or workspace/sidebar subscribers.
        } else if is_nav_only {
            let nrev = self.inner.nav_revision.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = self.inner.nav_watch_tx.send(nrev);
        } else {
            let wrev = self.inner.workspace_revision.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = self.inner.workspace_watch_tx.send(wrev);
        }
        if touches_elicitation {
            let erev = self
                .inner
                .elicitation_revision
                .fetch_add(1, Ordering::SeqCst)
                + 1;
            let _ = self.inner.elicitation_watch_tx.send(erev);
        }

        if !is_local_only {
            let _ = self
                .inner
                .ui_broadcast_tx
                .send(DesktopUiChange::StateUpdated {
                    revision: rev,
                    reason: reason_str,
                });
        }
    }

    fn emit_window_command(&self, action: impl Into<String>) {
        let _ = self
            .inner
            .ui_broadcast_tx
            .send(DesktopUiChange::WindowCommand {
                action: action.into(),
            });
    }

    // -------------------------------------------------------------------------
    // Background Event Pumps & Local Snapshot Hydration
    // -------------------------------------------------------------------------

    async fn spawn_local_event_pump(&self) {
        let transport = self.inner.local_hub.transport().clone();
        let Ok(Ok(mut sub)) = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.subscribe_events().await })
            .await
        else {
            return;
        };
        let controller = self.clone();
        let cancel = self.inner.cancel.clone();
        let local_pid = self.inner.local_profile_id.clone();
        let local_rid = self.inner.local_hub.runtime_id().to_string();

        self.inner.local_hub.spawn_on_hub(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    maybe_ev = sub.recv() => {
                        let Some(ev) = maybe_ev else {
                            break;
                        };
                        if let TransportEvent::HubEvent {
                            seq,
                            event_type,
                            payload,
                            ..
                        } = ev
                        {
                            if let Some(stream_ev) = translate_hub_event_to_stream(&event_type, &payload) {
                                controller.inner.stream_handle.push(stream_ev);
                            }
                            controller.inner.event_sink.emit(ClientEvent::HubEvent {
                                profile_id: local_pid.clone(),
                                runtime_id: Some(local_rid.clone()),
                                seq,
                                event_type: event_type.clone(),
                                payload,
                            });
                            if should_refresh_for_ws_event(&event_type) {
                                let _ = controller.refresh_local_snapshot().await;
                            }
                        }
                    }
                }
            }
        });
    }

    fn spawn_client_event_bridge(&self) {
        let controller = self.clone();
        let mut rx = self.inner.event_sink.subscribe();
        let cancel = self.inner.cancel.clone();

        self.inner.local_hub.spawn_on_hub(async move {
            let mut last_running_sig: Vec<(Option<String>, String)> = Vec::new();
            let mut last_elicitation_sig: Vec<String> = Vec::new();

            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    msg = rx.recv() => {
                        match msg {
                            Ok(ClientEvent::StreamBatchFlushed {
                                dirty_runs,
                                dirty_tasks,
                                events_ingested,
                                flushed_at_ms,
                            }) => {
                                {
                                    let mut ui = controller
                                        .inner
                                        .ui_state
                                        .write()
                                        .unwrap_or_else(|e| e.into_inner());
                                    ui.last_stream_flush_ms = flushed_at_ms;
                                }
                                let rev = controller.inner.revision.fetch_add(1, Ordering::SeqCst) + 1;
                                let _ = controller.inner.ui_watch_tx.send(rev);

                                // Always bump the 60Hz stream channel (consumed ONLY by active feed).
                                let srev = controller.inner.stream_revision.fetch_add(1, Ordering::SeqCst) + 1;
                                let _ = controller.inner.stream_watch_tx.send(srev);

                                // Only wake workspace/sidebar or elicitation subscribers when their
                                // structural signatures actually flipped (zero 60Hz sidebar repaints!).
                                let (running_sig, elicitation_sig) = controller
                                    .inner
                                    .stream_reducer
                                    .read()
                                    .map(|r| {
                                        let mut running: Vec<(Option<String>, String)> = r
                                            .active_runs
                                            .values()
                                            .filter(|run| {
                                                matches!(
                                                    run.status.as_str(),
                                                    "queued" | "running" | "starting"
                                                )
                                            })
                                            .filter_map(|run| {
                                                run.task_id
                                                    .as_ref()
                                                    .map(|tid| (run.project_id.clone(), tid.clone()))
                                            })
                                            .collect();
                                        running.sort();
                                        running.dedup();

                                        let mut elics: Vec<String> = r
                                            .pending_elicitations
                                            .iter()
                                            .map(|e| e.elicitation_id.clone())
                                            .collect();
                                        elics.sort();
                                        (running, elics)
                                    })
                                    .unwrap_or_default();

                                let running_changed = running_sig != last_running_sig;
                                if running_changed {
                                    last_running_sig = running_sig;
                                }
                                let elicitation_changed = elicitation_sig != last_elicitation_sig;
                                if elicitation_changed {
                                    last_elicitation_sig = elicitation_sig;
                                    let erev = controller
                                        .inner
                                        .elicitation_revision
                                        .fetch_add(1, Ordering::SeqCst)
                                        + 1;
                                    let _ = controller.inner.elicitation_watch_tx.send(erev);
                                }
                                if running_changed || elicitation_changed {
                                    let wrev = controller
                                        .inner
                                        .workspace_revision
                                        .fetch_add(1, Ordering::SeqCst)
                                        + 1;
                                    let _ = controller.inner.workspace_watch_tx.send(wrev);
                                }

                                let _ = controller.inner.ui_broadcast_tx.send(
                                    DesktopUiChange::StreamBatch {
                                        revision: rev,
                                        dirty_runs,
                                        dirty_tasks,
                                        events_ingested,
                                    },
                                );
                            }
                            Ok(ClientEvent::WorkspaceChanged { reason, .. }) => {
                                controller.notify_ui_changed(
                                    reason.unwrap_or_else(|| "workspace_changed".to_string()),
                                );
                            }
                            Ok(ClientEvent::BadgeCountChanged { .. }) => {
                                controller.notify_ui_changed("badge_changed");
                            }
                            Ok(ClientEvent::ConnectionStatusChanged { .. }) => {
                                controller.notify_ui_changed("connection_status");
                            }
                            Ok(_) => {}
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                controller.notify_ui_changed("event_lagged");
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        });
    }

    fn build_watcher_context(&self) -> HubWatcherContext {
        let secrets = Arc::clone(&self.inner.secrets);
        let cfg_dir = self.inner.config_dir.clone();
        HubWatcherContext::new(
            self.inner.config_dir.clone(),
            Arc::clone(&self.inner.config),
            Arc::clone(&self.inner.registry),
            Arc::clone(&self.inner.ssh_tunnel),
            self.inner.event_sink.clone().into_shared(),
        )
        .with_secret_provider(Arc::new(move |profile_id| {
            secrets.load_hub_password(&cfg_dir, profile_id)
        }))
    }

    fn spawn_remote_watcher(&self, profile_id: String) {
        if let Some(handle) = self.inner.local_hub.hub_runtime_handle() {
            let _enter = handle.enter();
            spawn_profile_watcher(self.build_watcher_context(), profile_id);
        }
    }

    fn start_remote_joined_watchers(&self) {
        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for profile in &cfg.profiles {
            if profile.include_in_workspace && profile.id != self.inner.local_profile_id {
                self.spawn_remote_watcher(profile.id.clone());
            }
        }
        let _ = spawn_joined_watchers;
    }

    /// Refreshes the in-process local Hub's snapshot into [`ConnectionRegistry`] and SQLite cache
    /// with zero HTTP/TCP hop.
    pub async fn refresh_local_snapshot(&self) -> Result<(), String> {
        let transport = self.inner.local_hub.transport().clone();
        let (state_res, attention_json, node_export_json) = self
            .inner
            .local_hub
            .run_on_hub(async move {
                let state_res = transport
                    .http_json_request("GET", "/api/hub/state?scope=local&stats=1", None)
                    .await;
                let attention_json = transport.fetch_attention().await.ok();
                let node_export_json = transport
                    .http_json_request("GET", "/api/hub/node-export", None)
                    .await
                    .ok();
                (state_res, attention_json, node_export_json)
            })
            .await?;
        let state_json = state_res.map_err(|e| format!("拉取本机 Hub 状态失败: {e}"))?;

        let (profile_id, profile_name, profile_url) = {
            let cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            let found = cfg
                .profiles
                .iter()
                .find(|p| p.id == self.inner.local_profile_id);
            (
                self.inner.local_profile_id.clone(),
                found
                    .map(|p| p.name.clone())
                    .unwrap_or_else(|| default_local_profile_name().to_string()),
                found
                    .map(|p| p.url.clone())
                    .unwrap_or_else(|| format!("http://127.0.0.1:{}", default_local_hub_port())),
            )
        };

        let runtime_id = self.inner.local_hub.runtime_id().to_string();
        let mut generation = self.inner.registry.current_generation(&profile_id);
        if generation == 0 {
            let (next_gen, _stop_rx, _refresh_rx) = self
                .inner
                .registry
                .begin_profile_watcher(&profile_id, Some(runtime_id.clone()));
            generation = next_gen;
        }

        let (projects, inbox, tasks, elicitations, mobile_export_status) =
            parse_source_snapshot_payload(
                &profile_id,
                &profile_name,
                &runtime_id,
                generation,
                &state_json,
                attention_json.as_ref(),
                node_export_json.as_ref(),
            );

        let hub_version = state_json
            .get("hubVersion")
            .or_else(|| state_json.get("version"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let capabilities = state_json
            .get("capabilities")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_else(|| vec!["scope_local".to_string(), "automations".to_string()]);

        // Persist projects & tasks into SQLite cache for offline fast-boot & search.
        let now = now_ms_i64();
        let cached_projects: Vec<CachedProjectRecord> = projects
            .iter()
            .map(|p| CachedProjectRecord {
                runtime_id: runtime_id.clone(),
                project_id: p.id.clone(),
                name: p.name.clone(),
                root: Some(p.root.clone()),
                is_general: p.is_general,
                open_count: p.open_count,
                attention_count: p.attention_count,
                running_count: p.running_count,
                payload_json: serde_json::to_string(p).unwrap_or_else(|_| "{}".to_string()),
                updated_at: now,
            })
            .collect();
        let _ = self
            .inner
            .cache_store
            .replace_projects(&runtime_id, &cached_projects);

        let mut tasks_by_project: HashMap<String, Vec<CachedTaskRecord>> = HashMap::new();
        for t in &tasks {
            tasks_by_project
                .entry(t.project_id.clone())
                .or_default()
                .push(CachedTaskRecord {
                    runtime_id: runtime_id.clone(),
                    project_id: t.project_id.clone(),
                    task_id: t.task_id.clone(),
                    title: t.title.clone(),
                    status: t
                        .task
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("open")
                        .to_string(),
                    derived_status: t.derived_status.clone(),
                    is_running: t.is_running,
                    payload_json: serde_json::to_string(&t.task)
                        .unwrap_or_else(|_| "{}".to_string()),
                    updated_at: t.updated_at as i64,
                });
        }
        for (pid, recs) in tasks_by_project {
            let _ = self
                .inner
                .cache_store
                .replace_tasks(&runtime_id, &pid, &recs);
        }

        self.inner.registry.apply_online_snapshot(
            &profile_id,
            generation,
            SourceOnlineUpdate {
                runtime_id: runtime_id.clone(),
                effective_url: profile_url,
                hub_version,
                capabilities,
                pid: Some(std::process::id()),
                projects,
                inbox,
                tasks,
                elicitations,
                mobile_export_status,
                keepalive_status: WslKeepaliveStatus::default(),
                node_runtime_aliases: HashMap::new(),
                seen_at: now_ms_u64(),
            },
        );

        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let sources = self.inner.registry.build_joined_source_snapshots(&cfg);
        let next_badge = (
            compute_deduplicated_badge_count(&sources) as usize,
            compute_deduplicated_running_count(&sources),
        );
        let badge_changed = {
            let mut prev = self
                .inner
                .last_badge_pair
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if *prev != next_badge {
                *prev = next_badge;
                true
            } else {
                false
            }
        };
        if badge_changed {
            self.inner
                .event_sink
                .emit_badge_count(next_badge.0, next_badge.1);
        }
        self.notify_ui_changed("local_snapshot_refreshed");
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Transport Resolution (Zero-Hop Local vs Remote HTTP+WS)
    // -------------------------------------------------------------------------

    fn effective_profile_id(&self, profile_id: Option<&str>) -> String {
        if let Some(pid) = profile_id.map(str::trim).filter(|s| !s.is_empty()) {
            return pid.to_string();
        }
        if let Some(selected) = self
            .inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .navigation
            .selected_profile_id
            .clone()
        {
            return selected;
        }
        self.inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_profile_id
            .clone()
            .unwrap_or_else(|| self.inner.local_profile_id.clone())
    }

    fn runtime_id_for_profile(&self, profile_id: &str) -> String {
        if profile_id == self.inner.local_profile_id {
            return self.inner.local_hub.runtime_id().to_string();
        }
        if let Some(meta) = self.inner.registry.get_meta(profile_id)
            && let Some(rt) = meta.runtime_id
        {
            return rt;
        }
        self.inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .profiles
            .iter()
            .find(|p| p.id == profile_id)
            .and_then(|p| p.runtime_id.clone())
            .unwrap_or_else(|| profile_id.to_string())
    }

    fn is_local_profile(&self, profile_id: &str) -> bool {
        profile_id == self.inner.local_profile_id
    }

    /// Returns `true` when `profile_id` (or the currently active profile if `None`) targets the
    /// in-process zero-hop local Hub rather than a remote HTTP/WS Hub.
    #[must_use]
    pub fn is_local_profile_id(&self, profile_id: Option<&str>) -> bool {
        let pid = self.effective_profile_id(profile_id);
        self.is_local_profile(&pid)
    }

    /// Resolves the active base URL and bearer token needed to open a remote `/ws/terminal` stream.
    pub fn resolve_remote_terminal_endpoint(
        &self,
        profile_id: &str,
    ) -> Result<crate::terminal::RemoteTerminalEndpoint, String> {
        let transport = self
            .resolve_remote_transport(profile_id)
            .map_err(|e| e.to_string())?;
        Ok(crate::terminal::RemoteTerminalEndpoint {
            profile_id: profile_id.to_string(),
            base_url: transport.base_url().to_string(),
            bearer_token: transport.bearer_token(),
        })
    }

    /// Creates or reuses a PTY terminal session on a remote Hub device.
    pub async fn create_remote_terminal(
        &self,
        profile_id: &str,
        project_id: &str,
        task_id: &str,
        cols: usize,
        rows: usize,
        reuse_existing: bool,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/terminals", encode_segment(task_id)),
            project_id,
        );
        self.request_json(
            Some(profile_id),
            "POST",
            &path,
            Some(json!({
                "cols": cols.max(20),
                "rows": rows.max(8),
                "reuseExisting": reuse_existing,
            })),
        )
        .await
    }

    /// Closes a PTY terminal session on a remote Hub device.
    pub async fn close_remote_terminal(
        &self,
        profile_id: &str,
        project_id: &str,
        task_id: &str,
        term_id: &str,
    ) -> Result<(), String> {
        let path = with_project_query(
            &format!(
                "/api/tasks/{}/terminals/{}",
                encode_segment(task_id),
                encode_segment(term_id)
            ),
            project_id,
        );
        let _ = self
            .request_json(Some(profile_id), "DELETE", &path, None)
            .await?;
        Ok(())
    }

    fn resolve_remote_transport(
        &self,
        profile_id: &str,
    ) -> TransportResult<Arc<RemoteHttpWsTransport>> {
        let profile = {
            let cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.profiles
                .iter()
                .find(|p| p.id == profile_id)
                .cloned()
                .ok_or_else(|| {
                    TransportError::InvalidInput(format!("未找到设备配置: {profile_id}"))
                })?
        };
        let effective_url = self
            .inner
            .registry
            .get_meta(profile_id)
            .and_then(|m| m.effective_url)
            .or_else(|| self.inner.ssh_tunnel.active_url(profile_id))
            .unwrap_or(profile.url);
        let bearer = self
            .inner
            .secrets
            .load_hub_password(&self.inner.config_dir, profile_id);

        let mut cache = self
            .inner
            .remote_transports
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some((cached_url, cached_bearer, cached_transport)) = cache.get(profile_id)
            && *cached_url == effective_url
            && *cached_bearer == bearer
        {
            return Ok(Arc::clone(cached_transport));
        }
        let transport = Arc::new(RemoteHttpWsTransport::new(
            effective_url.clone(),
            bearer.clone(),
        )?);
        cache.insert(
            profile_id.to_string(),
            (effective_url, bearer, Arc::clone(&transport)),
        );
        Ok(transport)
    }

    fn resolve_transport(&self, profile_id: &str) -> Result<Arc<dyn HubTransport>, String> {
        if self.is_local_profile(profile_id) {
            Ok(Arc::new(self.inner.local_hub.transport().clone()))
        } else {
            let remote = self
                .resolve_remote_transport(profile_id)
                .map_err(|e| e.to_string())?;
            Ok(remote)
        }
    }

    async fn request_json(
        &self,
        profile_id: Option<&str>,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let method_owned = method.to_string();
        let path_owned = path.to_string();
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move {
                transport
                    .http_json_request(&method_owned, &path_owned, body)
                    .await
            })
            .await?;
        res.map_err(|e| e.to_string())
    }

    // -------------------------------------------------------------------------
    // Navigation & Shell State Controls
    // -------------------------------------------------------------------------

    pub fn set_active_view(&self, view: ActiveView) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.active_view = view;
        }
        self.notify_ui_changed("active_view");
    }

    pub fn open_workspace_home(&self) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.active_view = ActiveView::WorkspaceHome;
            ui.navigation.quickbar_open = false;
        }
        self.notify_ui_changed("open_workspace_home");
    }

    /// Resolves the target `(profile_id, project_id)` for a new task canvas, matching
    /// `src/web/lib/quickNewTask.ts`: keeps the active project if valid, otherwise prefers
    /// the first non-general project (local first), falling back to `GENERAL_WORKSPACE_ID`.
    #[must_use]
    pub fn resolve_default_new_task_target(&self) -> (String, String) {
        let snap = self.ui_snapshot();
        let local_pid = self.local_profile_id().to_string();

        if let Some(cur_proj) = snap.navigation.selected_project_id.as_deref() {
            let cur_pid = snap
                .navigation
                .selected_profile_id
                .as_deref()
                .unwrap_or(local_pid.as_str());
            let valid =
                snap.workspace.sources.iter().any(|s| {
                    s.profile_id == cur_pid && s.projects.iter().any(|p| p.id == cur_proj)
                });
            if valid || cur_proj == mgs_protocol::project::GENERAL_WORKSPACE_ID {
                return (cur_pid.to_string(), cur_proj.to_string());
            }
        }

        // Prefer first non-general project on local Hub, then any joined source.
        if let Some(local_src) = snap
            .workspace
            .sources
            .iter()
            .find(|s| s.profile_id == local_pid)
            && let Some(proj) = local_src.projects.iter().find(|p| !p.is_general)
        {
            return (local_pid, proj.id.clone());
        }
        for src in &snap.workspace.sources {
            if let Some(proj) = src.projects.iter().find(|p| !p.is_general) {
                return (src.profile_id.clone(), proj.id.clone());
            }
        }

        (
            local_pid,
            mgs_protocol::project::GENERAL_WORKSPACE_ID.to_string(),
        )
    }

    /// Returns from Settings / Automations / Tray to the active task workspace, preserving the
    /// previously selected task if present, or opening the New Task canvas on the default project.
    pub fn return_to_workspace(&self) {
        let has_project = {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.quickbar_open = false;
            if ui.navigation.selected_project_id.is_some() {
                ui.navigation.active_view = ActiveView::TaskWorkspace;
                true
            } else {
                false
            }
        };
        if has_project {
            self.notify_ui_changed("active_view");
        } else {
            self.open_new_task();
        }
    }

    /// Navigates directly to the New Task composer canvas on the resolved default project.
    pub fn open_new_task(&self) {
        let (pid, proj_id) = self.resolve_default_new_task_target();
        self.select_task(Some(pid), Some(proj_id), None);
    }

    pub fn open_settings(&self, section: SettingsSection) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.active_view = ActiveView::Settings;
            ui.navigation.settings_section = section;
            ui.navigation.quickbar_open = false;
        }
        self.notify_ui_changed("open_settings");
    }

    pub fn open_automations(&self) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.active_view = ActiveView::Automations;
            ui.navigation.quickbar_open = false;
        }
        self.notify_ui_changed("open_automations");
    }

    pub fn set_settings_section(&self, section: SettingsSection) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if ui.navigation.settings_section == section {
                return;
            }
            ui.navigation.settings_section = section;
        }
        self.notify_ui_changed("settings_section");
    }

    pub fn request_code_dialog(&self, kind: &str) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.pending_code_dialog = Some(kind.to_string());
        }
        self.notify_ui_changed("request_code_dialog");
    }

    #[must_use]
    pub fn take_pending_code_dialog(&self) -> Option<String> {
        self.inner
            .ui_state
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .pending_code_dialog
            .take()
    }

    pub fn select_profile(&self, profile_id: impl Into<String>) {
        let pid = profile_id.into();
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.selected_profile_id = Some(pid);
            ui.navigation.selection_version += 1;
        }
        self.notify_ui_changed("select_profile");
    }

    pub fn select_project(&self, profile_id: Option<String>, project_id: Option<String>) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(pid) = profile_id {
                ui.navigation.selected_profile_id = Some(pid);
            }
            ui.navigation.selected_project_id = project_id;
            ui.navigation.active_view = ActiveView::TaskWorkspace;
            ui.navigation.selection_version += 1;
        }
        self.notify_ui_changed("select_project");
    }

    pub fn select_task(
        &self,
        profile_id: Option<String>,
        project_id: Option<String>,
        task_id: Option<String>,
    ) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(pid) = profile_id {
                ui.navigation.selected_profile_id = Some(pid);
            }
            if let Some(proj) = project_id {
                ui.navigation.selected_project_id = Some(proj);
            }
            let is_new_canvas = task_id.is_none();
            ui.navigation.selected_task_id = task_id;
            ui.navigation.active_view = ActiveView::TaskWorkspace;
            if is_new_canvas {
                ui.navigation.right_panel_open = false;
            }
            ui.navigation.selection_version += 1;
        }
        self.notify_ui_changed("select_task");
    }

    pub fn set_right_panel_open(&self, open: bool) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.right_panel_open = open;
        }
        self.notify_ui_changed("right_panel_open");
    }

    pub fn set_right_panel_tab(&self, tab: RightPanelTab) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.right_panel_open = true;
            ui.navigation.right_panel_tab = tab;
        }
        self.notify_ui_changed("right_panel_tab");
    }

    pub fn toggle_right_panel_tab(&self, tab: RightPanelTab) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if ui.navigation.right_panel_open && ui.navigation.right_panel_tab == tab {
                ui.navigation.right_panel_open = false;
            } else {
                ui.navigation.right_panel_open = true;
                ui.navigation.right_panel_tab = tab;
            }
        }
        self.notify_ui_changed("toggle_right_panel_tab");
    }

    pub fn set_sidebar_open(&self, open: bool) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.sidebar_open = open;
        }
        self.notify_ui_changed("sidebar_open");
    }

    pub fn set_sidebar_width(&self, width: f32) {
        let clamped = LayoutMetrics::MANGOSTEEN.clamp_sidebar_width(width);
        let rounded = clamped.round() as u32;
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if (ui.navigation.sidebar_width - clamped).abs() < 0.5 {
                return;
            }
            ui.navigation.sidebar_width = clamped;
        }
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            if cfg.sidebar_width != Some(rounded) {
                cfg.sidebar_width = Some(rounded);
                let _ = save_config(&self.inner.config_dir, &cfg);
            }
        }
        self.notify_ui_changed("sidebar_width");
    }

    pub fn set_right_panel_width(&self, width: f32) {
        let clamped = width.clamp(LayoutMetrics::MANGOSTEEN.right_panel_min_width, 880.0);
        let rounded = clamped.round() as u32;
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if (ui.navigation.right_panel_width - clamped).abs() < 0.5 {
                return;
            }
            ui.navigation.right_panel_width = clamped;
        }
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            if cfg.right_panel_width != Some(rounded) {
                cfg.right_panel_width = Some(rounded);
                let _ = save_config(&self.inner.config_dir, &cfg);
            }
        }
        self.notify_ui_changed("right_panel_width");
    }

    pub fn set_task_filter(&self, filter: TaskFilter) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.task_filter = filter;
        }
        self.notify_ui_changed("task_filter");
    }

    pub fn set_theme_mode(&self, mode: MangosteenThemeMode) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.theme_mode = mode;
        }
        let persisted = match mode {
            MangosteenThemeMode::System => "system",
            MangosteenThemeMode::Light => "light",
            MangosteenThemeMode::Dark => "dark",
        };
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            if cfg.theme_mode.as_deref() != Some(persisted) {
                cfg.theme_mode = Some(persisted.to_string());
                let _ = save_config(&self.inner.config_dir, &cfg);
            }
        }
        self.notify_ui_changed("theme_mode");
    }

    pub fn set_motion_preference(&self, pref: MotionPreference) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.motion_preference = pref;
        }
        let persisted = match pref {
            MotionPreference::Full => "full",
            MotionPreference::Reduced => "reduced",
        };
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            if cfg.motion_preference.as_deref() != Some(persisted) {
                cfg.motion_preference = Some(persisted.to_string());
                let _ = save_config(&self.inner.config_dir, &cfg);
            }
        }
        self.notify_ui_changed("motion_preference");
    }

    pub fn set_quick_bar_shortcut(&self, shortcut: &str) -> Result<String, String> {
        let trimmed = shortcut.trim();
        if trimmed.is_empty() {
            return Err("全局快捷键不能为空".to_string());
        }
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.quick_bar_shortcut = trimmed.to_string();
            save_config(&self.inner.config_dir, &cfg)?;
        }
        self.notify_ui_changed("quick_bar_shortcut");
        Ok(trimmed.to_string())
    }

    #[must_use]
    pub fn get_close_to_tray(&self) -> bool {
        self.inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .close_to_tray
    }

    pub fn set_close_to_tray(&self, enabled: bool) -> Result<(), String> {
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.close_to_tray = enabled;
            save_config(&self.inner.config_dir, &cfg)?;
        }
        self.notify_ui_changed("close_to_tray");
        Ok(())
    }

    #[must_use]
    pub fn get_default_model_target(&self) -> Option<(String, String)> {
        let cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        match (&cfg.default_model_harness, &cfg.default_model_id) {
            (Some(h), Some(m)) if !h.trim().is_empty() && !m.trim().is_empty() => {
                Some((h.clone(), m.clone()))
            }
            _ => None,
        }
    }

    pub fn set_default_model_target(&self, target: Option<(String, String)>) -> Result<(), String> {
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            match target {
                Some((h, m)) if !h.trim().is_empty() && !m.trim().is_empty() => {
                    cfg.default_model_harness = Some(h.trim().to_string());
                    cfg.default_model_id = Some(m.trim().to_string());
                }
                _ => {
                    cfg.default_model_harness = None;
                    cfg.default_model_id = None;
                }
            }
            save_config(&self.inner.config_dir, &cfg)?;
        }
        self.notify_ui_changed("default_model_target");
        Ok(())
    }

    pub fn set_search_dialog_open(&self, open: bool) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.search_dialog_open = open;
        }
        self.notify_ui_changed("search_dialog");
    }

    pub fn set_quickbar_open(&self, open: bool) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.navigation.quickbar_open = open;
        }
        self.notify_ui_changed("quickbar");
    }

    // -------------------------------------------------------------------------
    // Per-Task Draft Persistence (SQLite), Last Model/Branch, Diff Comments & Search
    // -------------------------------------------------------------------------

    pub fn save_draft(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        draft: &ComposerDraft,
    ) -> Result<(), String> {
        let pid = self.effective_profile_id(profile_id);
        let runtime_id = self.runtime_id_for_profile(&pid);
        if draft.is_empty() {
            self.inner
                .cache_store
                .delete_draft(&runtime_id, project_id, task_id)
                .map_err(|e| format!("清理草稿失败: {e}"))?;
        } else {
            let meta_json =
                serde_json::to_string(draft).map_err(|e| format!("序列化草稿元数据失败: {e}"))?;
            self.inner
                .cache_store
                .save_draft(
                    &runtime_id,
                    project_id,
                    task_id,
                    &draft.text,
                    Some(&meta_json),
                )
                .map_err(|e| format!("保存草稿失败: {e}"))?;
        }
        self.notify_ui_changed("draft_saved");
        Ok(())
    }

    pub fn load_draft(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<ComposerDraft, String> {
        let pid = self.effective_profile_id(profile_id);
        let runtime_id = self.runtime_id_for_profile(&pid);
        let Some(rec) = self
            .inner
            .cache_store
            .load_draft(&runtime_id, project_id, task_id)
            .map_err(|e| format!("读取草稿失败: {e}"))?
        else {
            return Ok(ComposerDraft::default());
        };
        if let Some(meta) = rec.meta_json
            && let Ok(mut parsed) = serde_json::from_str::<ComposerDraft>(&meta)
        {
            if parsed.text.is_empty() && !rec.text.is_empty() {
                parsed.text = rec.text;
            }
            return Ok(parsed);
        }
        Ok(ComposerDraft {
            text: rec.text,
            ..ComposerDraft::default()
        })
    }

    pub fn clear_draft(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<(), String> {
        let pid = self.effective_profile_id(profile_id);
        let runtime_id = self.runtime_id_for_profile(&pid);
        self.inner
            .cache_store
            .delete_draft(&runtime_id, project_id, task_id)
            .map_err(|e| format!("删除草稿失败: {e}"))?;
        self.notify_ui_changed("draft_cleared");
        Ok(())
    }

    pub fn remember_last_model(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        choice: LastModelChoice,
    ) {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.last_model_by_project
                .insert((rid, project_id.to_string()), choice);
        }
        self.notify_ui_changed("last_model");
    }

    #[must_use]
    pub fn last_model_for_project(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Option<LastModelChoice> {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        self.inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .last_model_by_project
            .get(&(rid, project_id.to_string()))
            .cloned()
    }

    pub fn remember_last_branch(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        choice: LastBranchChoice,
    ) {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.last_branch_by_project
                .insert((rid, project_id.to_string()), choice);
        }
        self.notify_ui_changed("last_branch");
    }

    #[must_use]
    pub fn last_branch_for_project(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Option<LastBranchChoice> {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        self.inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .last_branch_by_project
            .get(&(rid, project_id.to_string()))
            .cloned()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_diff_comment(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        file_path: impl Into<String>,
        line: u32,
        side: impl Into<String>,
        body: impl Into<String>,
    ) -> DiffReviewComment {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        let comment = DiffReviewComment {
            id: format!("dc-{}", &Uuid::new_v4().simple().to_string()[..10]),
            file_path: file_path.into(),
            line,
            side: side.into(),
            body: body.into(),
            created_at: now_ms_i64(),
        };
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.diff_comments_by_task
                .entry((rid, project_id.to_string(), task_id.to_string()))
                .or_default()
                .push(comment.clone());
        }
        self.notify_ui_changed("diff_comment_added");
        comment
    }

    pub fn remove_diff_comment(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        comment_id: &str,
    ) -> bool {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        let removed = {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(list) = ui.diff_comments_by_task.get_mut(&(
                rid,
                project_id.to_string(),
                task_id.to_string(),
            )) {
                let before = list.len();
                list.retain(|c| c.id != comment_id);
                list.len() != before
            } else {
                false
            }
        };
        if removed {
            self.notify_ui_changed("diff_comment_removed");
        }
        removed
    }

    #[must_use]
    pub fn list_diff_comments(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Vec<DiffReviewComment> {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        self.inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .diff_comments_by_task
            .get(&(rid, project_id.to_string(), task_id.to_string()))
            .cloned()
            .unwrap_or_default()
    }

    pub fn clear_diff_comments(&self, profile_id: Option<&str>, project_id: &str, task_id: &str) {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.diff_comments_by_task
                .remove(&(rid, project_id.to_string(), task_id.to_string()));
        }
        self.notify_ui_changed("diff_comments_cleared");
    }

    // -------------------------------------------------------------------------
    // Live Dev Server Preview & Interactive Context Chips
    // -------------------------------------------------------------------------

    #[must_use]
    pub fn preview_sub_mode(&self) -> PreviewSubMode {
        self.inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .preview_sub_mode
    }

    pub fn set_preview_sub_mode(&self, mode: PreviewSubMode) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if ui.preview_sub_mode == mode {
                return;
            }
            ui.preview_sub_mode = mode;
        }
        self.notify_ui_changed("preview_sub_mode");
    }

    /// Opens the right inspector directly to the Live Dev Server preview tab.
    pub fn open_live_preview_tab(&self) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.preview_sub_mode = PreviewSubMode::LiveApp;
            ui.navigation.right_panel_tab = RightPanelTab::SandboxPreview;
            ui.navigation.right_panel_open = true;
        }
        self.notify_ui_changed("preview_sub_mode");
    }

    /// Opens the right inspector directly to the static HTML/Mermaid artifact preview sub-mode.
    pub fn open_artifact_preview_tab(&self) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.preview_sub_mode = PreviewSubMode::Artifact;
            ui.navigation.right_panel_tab = RightPanelTab::SandboxPreview;
            ui.navigation.right_panel_open = true;
        }
        self.notify_ui_changed("preview_sub_mode");
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_preview_context(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        kind: PreviewContextKind,
        label: impl Into<String>,
        detail: impl Into<String>,
        url: Option<String>,
    ) -> PreviewContextChip {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        let chip = PreviewContextChip {
            id: format!("pv-{}", &Uuid::new_v4().simple().to_string()[..10]),
            kind,
            label: label.into(),
            detail: detail.into(),
            url,
            created_at: now_ms_i64(),
        };
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let entry = ui
                .preview_contexts_by_task
                .entry((rid, project_id.to_string(), task_id.to_string()))
                .or_default();
            // Cap attached chips per task to 12 to prevent prompt bloat.
            if entry.len() >= 12 {
                entry.remove(0);
            }
            entry.push(chip.clone());
        }
        self.notify_ui_changed("preview_context_added");
        chip
    }

    pub fn remove_preview_context(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        chip_id: &str,
    ) -> bool {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        let removed = {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(list) = ui.preview_contexts_by_task.get_mut(&(
                rid,
                project_id.to_string(),
                task_id.to_string(),
            )) {
                let before = list.len();
                list.retain(|c| c.id != chip_id);
                list.len() != before
            } else {
                false
            }
        };
        if removed {
            self.notify_ui_changed("preview_context_removed");
        }
        removed
    }

    #[must_use]
    pub fn list_preview_contexts(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Vec<PreviewContextChip> {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        self.inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .preview_contexts_by_task
            .get(&(rid, project_id.to_string(), task_id.to_string()))
            .cloned()
            .unwrap_or_default()
    }

    pub fn clear_preview_contexts(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        let existed = {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            ui.preview_contexts_by_task
                .remove(&(rid, project_id.to_string(), task_id.to_string()))
                .is_some()
        };
        if existed {
            self.notify_ui_changed("preview_contexts_cleared");
        }
    }

    #[must_use]
    pub fn cached_task_preview(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Option<TaskPreviewStatusSummary> {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        self.inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .preview_status_by_task
            .get(&(rid, project_id.to_string(), task_id.to_string()))
            .cloned()
    }

    fn store_cached_task_preview(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        summary: TaskPreviewStatusSummary,
    ) {
        let pid = self.effective_profile_id(profile_id);
        let rid = self.runtime_id_for_profile(&pid);
        let changed = {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let key = (rid, project_id.to_string(), task_id.to_string());
            let prev = ui.preview_status_by_task.get(&key);
            if prev == Some(&summary) {
                false
            } else {
                ui.preview_status_by_task.insert(key, summary);
                true
            }
        };
        if changed {
            self.notify_ui_changed("preview_status_updated");
        }
    }

    fn parse_preview_summary(
        &self,
        profile_id: Option<&str>,
        response: &Value,
    ) -> TaskPreviewStatusSummary {
        let preview = response.get("preview").unwrap_or(response);
        let state = preview
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("idle")
            .to_string();
        let port = preview
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok());
        let raw_url = preview
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let command = preview
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let error = preview
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let log_tail = preview
            .get("logTail")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let pid = preview
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        let started_at = preview.get("startedAt").and_then(Value::as_i64);
        let idle_timeout_ms = preview
            .get("idleTimeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(15 * 60 * 1000);

        let (resolved_url, remote_loopback_warning) =
            self.resolve_preview_url_for_profile(profile_id, raw_url.as_deref(), port);

        TaskPreviewStatusSummary {
            state,
            port,
            url: resolved_url,
            command,
            error,
            log_tail,
            pid,
            started_at,
            idle_timeout_ms,
            remote_loopback_warning,
        }
    }

    /// Resolves a preview URL for the target profile:
    /// - Local/WSL profiles keep loopback URLs directly (`http://127.0.0.1:<port>`).
    /// - Remote HTTP/SSH profiles rewrite loopback hosts to the remote Hub's host when possible
    ///   and surface a clear hint when the dev server binds strictly to remote `127.0.0.1`.
    fn resolve_preview_url_for_profile(
        &self,
        profile_id: Option<&str>,
        raw_url: Option<&str>,
        port: Option<u16>,
    ) -> (Option<String>, Option<String>) {
        let pid = self.effective_profile_id(profile_id);
        let base_url = raw_url
            .map(ToString::to_string)
            .or_else(|| port.map(|p| format!("http://127.0.0.1:{p}")));
        let Some(url_str) = base_url else {
            return (None, None);
        };
        if self.is_local_profile(&pid) {
            return (Some(url_str), None);
        }
        let profile = self.list_profiles().into_iter().find(|p| p.id == pid);
        let Some(prof) = profile else {
            return (Some(url_str), None);
        };
        if is_local_host_profile_kind(&prof.kind) {
            return (Some(url_str), None);
        }
        let Ok(mut parsed) = url::Url::parse(&url_str) else {
            return (Some(url_str), None);
        };
        let is_loopback = matches!(
            parsed.host_str(),
            Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
        );
        if !is_loopback {
            return (Some(url_str), None);
        }
        if let Ok(hub_url) = url::Url::parse(&prof.url)
            && let Some(remote_host) = hub_url.host_str()
            && !matches!(remote_host, "127.0.0.1" | "localhost" | "::1")
        {
            let _ = parsed.set_host(Some(remote_host));
            let warning = Some(format!(
                "远端设备「{}」的开发服务监听在回环端口，已尝试映射到 {}；若无法访问请在命令中绑定 --host 0.0.0.0 或配置 SSH 端口转发。",
                prof.name, parsed
            ));
            return (Some(parsed.to_string()), warning);
        }
        let warning = Some(format!(
            "远端设备「{}」使用隧道连接，若内嵌预览无法直连此端口，请使用外置端口转发或终端确认绑定地址。",
            prof.name
        ));
        (Some(url_str), warning)
    }

    pub async fn get_task_preview(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<TaskPreviewStatusSummary, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/preview", encode_segment(task_id)),
            project_id,
        );
        let res = self.request_json(profile_id, "GET", &path, None).await?;
        let summary = self.parse_preview_summary(profile_id, &res);
        self.store_cached_task_preview(profile_id, project_id, task_id, summary.clone());
        Ok(summary)
    }

    pub async fn start_task_preview(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        command_override: Option<String>,
        persist: bool,
    ) -> Result<TaskPreviewStatusSummary, String> {
        // Optimistically mark Starting so TaskHeader and preview toolbar respond immediately.
        let mut optimistic = self
            .cached_task_preview(profile_id, project_id, task_id)
            .unwrap_or_default();
        optimistic.state = "starting".to_string();
        optimistic.error = None;
        if let Some(ref cmd) = command_override
            && !cmd.trim().is_empty()
        {
            optimistic.command = cmd.trim().to_string();
        }
        self.store_cached_task_preview(profile_id, project_id, task_id, optimistic);

        let path = with_project_query(
            &format!("/api/tasks/{}/preview", encode_segment(task_id)),
            project_id,
        );
        let mut body = serde_json::Map::new();
        if let Some(cmd) = command_override
            && !cmd.trim().is_empty()
        {
            body.insert("command".to_string(), Value::String(cmd.trim().to_string()));
        }
        if persist {
            body.insert("persist".to_string(), Value::Bool(true));
        }
        match self
            .request_json(profile_id, "POST", &path, Some(Value::Object(body)))
            .await
        {
            Ok(res) => {
                let summary = self.parse_preview_summary(profile_id, &res);
                self.store_cached_task_preview(profile_id, project_id, task_id, summary.clone());
                Ok(summary)
            }
            Err(err) => {
                let mut failed = self
                    .cached_task_preview(profile_id, project_id, task_id)
                    .unwrap_or_default();
                failed.state = "failed".to_string();
                failed.error = Some(err.clone());
                // Fetch latest log_tail if available on the backend after failure.
                if let Ok(latest) = self.request_json(profile_id, "GET", &path, None).await {
                    let parsed = self.parse_preview_summary(profile_id, &latest);
                    if parsed.log_tail.is_some() {
                        failed.log_tail = parsed.log_tail;
                    }
                    if parsed.error.is_some() {
                        failed.error = parsed.error;
                    }
                }
                self.store_cached_task_preview(profile_id, project_id, task_id, failed);
                Err(err)
            }
        }
    }

    pub async fn stop_task_preview(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<TaskPreviewStatusSummary, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/preview", encode_segment(task_id)),
            project_id,
        );
        let res = self.request_json(profile_id, "DELETE", &path, None).await?;
        let summary = self.parse_preview_summary(profile_id, &res);
        self.store_cached_task_preview(profile_id, project_id, task_id, summary.clone());
        Ok(summary)
    }

    pub async fn save_project_preview_command(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        command: Option<String>,
    ) -> Result<(), String> {
        let trimmed = command
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let path = with_project_query("/api/project", project_id);
        let payload = json!({
            "worktree": {
                "previewCommand": trimmed,
            }
        });
        self.request_json(profile_id, "PATCH", &path, Some(payload))
            .await?;
        Ok(())
    }

    /// Lists all active local Dev Server previews directly from the embedded `PreviewManager`.
    #[must_use]
    pub fn list_local_active_previews(&self) -> Vec<(String, TaskPreviewStatusSummary)> {
        self.inner
            .local_hub
            .preview_manager()
            .list_active_previews()
            .into_iter()
            .map(|info| {
                let tid = info.task_id.clone();
                let summary = TaskPreviewStatusSummary {
                    state: info.state.as_str().to_string(),
                    port: info.port,
                    url: info.url,
                    command: info.command,
                    error: info.error,
                    log_tail: info.log_tail,
                    pid: info.pid,
                    started_at: info.started_at,
                    idle_timeout_ms: info.idle_timeout_ms,
                    remote_loopback_warning: None,
                };
                (tid, summary)
            })
            .collect()
    }

    /// Global search across all joined devices, projects, and open tasks (`⌘K`).
    #[must_use]
    pub fn search_global(&self, query: &str) -> Vec<SearchResultItem> {
        let q = query.trim().to_ascii_lowercase();
        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let workspace = self.inner.registry.build_workspace_snapshot(&cfg);
        let mut hits = Vec::new();

        for source in &workspace.sources {
            if q.is_empty() || source.name.to_ascii_lowercase().contains(&q) {
                hits.push(SearchResultItem {
                    kind: "device".to_string(),
                    profile_id: source.profile_id.clone(),
                    runtime_id: source.runtime_id.clone(),
                    profile_name: source.name.clone(),
                    project_id: None,
                    task_id: None,
                    title: source.name.clone(),
                    subtitle: source.url.clone(),
                    status: Some(format!("{:?}", source.status).to_ascii_lowercase()),
                    score: if q.is_empty() { 10 } else { 50 },
                });
            }

            for proj in &source.projects {
                let name_l = proj.name.to_ascii_lowercase();
                let id_l = proj.id.to_ascii_lowercase();
                let root_l = proj.root.to_ascii_lowercase();
                let score = if q.is_empty() {
                    20
                } else if name_l == q || id_l == q {
                    100
                } else if name_l.starts_with(&q) {
                    85
                } else if name_l.contains(&q) || id_l.contains(&q) || root_l.contains(&q) {
                    65
                } else {
                    0
                };
                if score > 0 {
                    hits.push(SearchResultItem {
                        kind: "project".to_string(),
                        profile_id: source.profile_id.clone(),
                        runtime_id: source.runtime_id.clone(),
                        profile_name: source.name.clone(),
                        project_id: Some(proj.id.clone()),
                        task_id: None,
                        title: proj.name.clone(),
                        subtitle: format!("{} · {}", source.name, proj.root),
                        status: Some(if proj.online { "online" } else { "offline" }.to_string()),
                        score,
                    });
                }
            }
        }

        for task in &workspace.tasks {
            let title_l = task.title.to_ascii_lowercase();
            let id_l = task.task_id.to_ascii_lowercase();
            let proj_l = task.project_name.to_ascii_lowercase();
            let score = if q.is_empty() {
                30
            } else if title_l == q || id_l == q {
                120
            } else if title_l.starts_with(&q) {
                95
            } else if title_l.contains(&q) || id_l.contains(&q) || proj_l.contains(&q) {
                75
            } else {
                0
            };
            if score > 0 {
                hits.push(SearchResultItem {
                    kind: "task".to_string(),
                    profile_id: task.profile_id.clone(),
                    runtime_id: Some(task.runtime_id.clone()),
                    profile_name: task.profile_name.clone(),
                    project_id: Some(task.project_id.clone()),
                    task_id: Some(task.task_id.clone()),
                    title: task.title.clone(),
                    subtitle: format!("{} · {}", task.profile_name, task.project_name),
                    status: Some(task.derived_status.clone()),
                    score,
                });
            }
        }

        hits.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| a.kind.cmp(&b.kind))
                .then_with(|| a.title.cmp(&b.title))
        });
        hits.truncate(64);
        hits
    }

    // -------------------------------------------------------------------------
    // Profiles, Multi-Device Workspace & Provisioning
    // -------------------------------------------------------------------------

    fn build_profile_views(&self, cfg: &DesktopConfig) -> Vec<HubProfileView> {
        cfg.profiles
            .iter()
            .map(|p| {
                let meta = self.inner.registry.get_meta(&p.id);
                HubProfileView {
                    id: p.id.clone(),
                    name: p.name.clone(),
                    url: p.url.clone(),
                    kind: p.kind.clone(),
                    is_in_process_local: p.id == self.inner.local_profile_id,
                    wsl_distro: p.wsl_distro.clone(),
                    ssh_target: p.ssh_target.clone(),
                    ssh_remote_port: p.ssh_remote_port,
                    use_ssh_tunnel: p.use_ssh_tunnel,
                    has_password: self
                        .inner
                        .secrets
                        .has_hub_password(&self.inner.config_dir, &p.id),
                    is_active: cfg.active_profile_id.as_deref() == Some(p.id.as_str()),
                    runtime_id: meta
                        .as_ref()
                        .and_then(|m| m.runtime_id.clone())
                        .or_else(|| p.runtime_id.clone()),
                    observed_runtime_id: meta.as_ref().and_then(|m| m.observed_runtime_id.clone()),
                    include_in_workspace: p.include_in_workspace,
                    wsl_keepalive_enabled: p.wsl_keepalive_enabled,
                    connection_status: meta
                        .as_ref()
                        .map(|m| m.status)
                        .unwrap_or(ConnectionStatus::Idle),
                    last_seen_at: meta.as_ref().and_then(|m| m.last_seen_at),
                    last_error: meta.as_ref().and_then(|m| m.error.clone()),
                    created_at: p.created_at,
                    updated_at: p.updated_at,
                }
            })
            .collect()
    }

    #[must_use]
    pub fn list_profiles(&self) -> Vec<HubProfileView> {
        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        self.build_profile_views(&cfg)
    }

    #[must_use]
    pub fn workspace_snapshot(&self) -> WorkspaceSnapshot {
        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        self.inner.registry.build_workspace_snapshot(&cfg)
    }

    pub async fn refresh_workspace(&self) -> Result<WorkspaceSnapshot, String> {
        self.refresh_local_snapshot().await?;
        self.inner.registry.trigger_refresh_all();
        Ok(self.workspace_snapshot())
    }

    pub async fn save_profile(&self, input: SaveProfileInput) -> Result<HubProfileView, String> {
        let saved = {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            let patch = ProfileMetadataPatch {
                kind: input.kind,
                wsl_distro: input.wsl_distro.map(Some),
                ssh_target: input.ssh_target.map(Some),
                ssh_remote_port: input.ssh_remote_port.map(Some),
                use_ssh_tunnel: input.use_ssh_tunnel,
                include_in_workspace: input.include_in_workspace,
                ..ProfileMetadataPatch::default()
            };
            let saved = upsert_profile_with_meta(
                &mut cfg,
                input.id,
                input.name,
                input.url,
                input.activate.unwrap_or(false),
                patch,
            )?;
            save_config(&self.inner.config_dir, &cfg)?;
            saved
        };

        if input.clear_password == Some(true) {
            self.inner
                .secrets
                .delete_hub_password(&self.inner.config_dir, &saved.id)?;
        } else if let Some(ref pwd) = input.password {
            self.inner
                .secrets
                .store_hub_password(&self.inner.config_dir, &saved.id, pwd)?;
        }

        if saved.id != self.inner.local_profile_id {
            if saved.include_in_workspace {
                self.spawn_remote_watcher(saved.id.clone());
            } else {
                self.inner.registry.stop_profile_watcher(&saved.id, true);
                self.inner.ssh_tunnel.stop_profile(&saved.id);
            }
        }

        self.notify_ui_changed("profile_saved");
        self.list_profiles()
            .into_iter()
            .find(|p| p.id == saved.id)
            .ok_or_else(|| "保存配置后无法读取配置视图".to_string())
    }

    pub async fn delete_profile(&self, profile_id: &str) -> Result<Vec<HubProfileView>, String> {
        if profile_id == self.inner.local_profile_id {
            return Err("无法删除本机内置 Hub 配置".to_string());
        }
        let runtime_id = self.runtime_id_for_profile(profile_id);
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            delete_profile(&mut cfg, profile_id)?;
            save_config(&self.inner.config_dir, &cfg)?;
        }
        self.inner.registry.remove_profile(profile_id);
        self.inner.ssh_tunnel.stop_profile(profile_id);
        self.inner
            .remote_transports
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(profile_id);
        let _ = self
            .inner
            .secrets
            .delete_hub_password(&self.inner.config_dir, profile_id);
        let _ = self.inner.cache_store.wipe_runtime(&runtime_id);
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if ui.navigation.selected_profile_id.as_deref() == Some(profile_id) {
                ui.navigation.selected_profile_id = Some(self.inner.local_profile_id.clone());
                ui.navigation.selected_project_id = None;
                ui.navigation.selected_task_id = None;
                ui.navigation.right_panel_open = false;
                ui.navigation.selection_version += 1;
            }
        }
        self.notify_ui_changed("profile_deleted");
        Ok(self.list_profiles())
    }

    pub async fn switch_profile(&self, profile_id: &str) -> Result<HubProfileView, String> {
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            if !cfg.profiles.iter().any(|p| p.id == profile_id) {
                return Err(format!("未找到设备配置: {profile_id}"));
            }
            cfg.active_profile_id = Some(profile_id.to_string());
            save_config(&self.inner.config_dir, &cfg)?;
        }
        self.select_profile(profile_id.to_string());
        self.list_profiles()
            .into_iter()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| "切换配置失败".to_string())
    }

    pub async fn join_workspace(&self, profile_id: &str) -> Result<WorkspaceSnapshot, String> {
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            let target = cfg
                .profiles
                .iter_mut()
                .find(|p| p.id == profile_id)
                .ok_or_else(|| format!("未找到设备配置: {profile_id}"))?;
            target.include_in_workspace = true;
            save_config(&self.inner.config_dir, &cfg)?;
        }
        if self.is_local_profile(profile_id) {
            self.refresh_local_snapshot().await?;
        } else {
            self.spawn_remote_watcher(profile_id.to_string());
        }
        self.notify_ui_changed("profile_joined");
        Ok(self.workspace_snapshot())
    }

    pub async fn leave_workspace(&self, profile_id: &str) -> Result<WorkspaceSnapshot, String> {
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            let target = cfg
                .profiles
                .iter_mut()
                .find(|p| p.id == profile_id)
                .ok_or_else(|| format!("未找到设备配置: {profile_id}"))?;
            target.include_in_workspace = false;
            save_config(&self.inner.config_dir, &cfg)?;
        }
        if !self.is_local_profile(profile_id) {
            self.inner.registry.stop_profile_watcher(profile_id, true);
            self.inner.ssh_tunnel.stop_profile(profile_id);
        }
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if ui.navigation.selected_profile_id.as_deref() == Some(profile_id) {
                ui.navigation.selected_profile_id = Some(self.inner.local_profile_id.clone());
                ui.navigation.selected_project_id = None;
                ui.navigation.selected_task_id = None;
                ui.navigation.right_panel_open = false;
                ui.navigation.selection_version += 1;
            }
        }
        self.notify_ui_changed("profile_left");
        Ok(self.workspace_snapshot())
    }

    pub async fn detect_environment(&self) -> DesktopEnvironmentInfo {
        let res_dir = resolve_bundled_resource_dir();
        let bundled_available = res_dir.is_some();
        self.inner
            .local_hub
            .run_on_hub(async move { detect_environment(res_dir.as_deref()).await })
            .await
            .unwrap_or_else(|_| DesktopEnvironmentInfo {
                platform: std::env::consts::OS.to_string(),
                arch: std::env::consts::ARCH.to_string(),
                default_local_port: default_local_hub_port(),
                bundled_seed_available: bundled_available,
                local_hub_reachable: true,
                local_hub_version: None,
                local_mgs_path: None,
                wsl_distros: Vec::new(),
                ssh_available: false,
                ssh_hosts: Vec::new(),
            })
    }

    pub async fn provision_local_hub(&self, port: Option<u16>) -> Result<ProvisionResult, String> {
        let sink = self.inner.event_sink.clone().into_shared();
        let target_port = port.unwrap_or_else(default_local_hub_port);
        let res_dir = resolve_bundled_resource_dir();
        self.inner
            .local_hub
            .run_on_hub(async move {
                provision_local_mac_hub(&sink, res_dir.as_deref(), target_port).await
            })
            .await?
    }

    pub async fn provision_wsl_hub(
        &self,
        distro: &str,
        port: Option<u16>,
        allow_download: bool,
    ) -> Result<ProvisionResult, String> {
        let sink = self.inner.event_sink.clone().into_shared();
        let distro_owned = distro.to_string();
        let target_port = port.unwrap_or(4318);
        self.inner
            .local_hub
            .run_on_hub(async move {
                provision_wsl_hub(&sink, &distro_owned, target_port, allow_download).await
            })
            .await?
    }

    pub async fn provision_ssh_hub(
        &self,
        ssh_target: &str,
        remote_port: Option<u16>,
        use_tunnel: bool,
    ) -> Result<ProvisionResult, String> {
        let sink = self.inner.event_sink.clone().into_shared();
        let target_owned = ssh_target.to_string();
        let port = remote_port.unwrap_or(4318);
        self.inner
            .local_hub
            .run_on_hub(
                async move { provision_ssh_hub(&sink, &target_owned, port, use_tunnel).await },
            )
            .await?
    }

    // -------------------------------------------------------------------------
    // Projects & Git Branches
    // -------------------------------------------------------------------------

    pub async fn list_projects(&self, profile_id: Option<&str>) -> Result<Value, String> {
        self.request_json(profile_id, "GET", "/api/hub/state?scope=local", None)
            .await
    }

    pub async fn register_project(
        &self,
        profile_id: Option<&str>,
        root: &str,
        name: Option<&str>,
        activate: bool,
    ) -> Result<Value, String> {
        let mut body = json!({
            "root": root,
            "activate": activate,
        });
        if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty())
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("name".into(), Value::String(n.to_string()));
        }
        let res = self
            .request_json(profile_id, "POST", "/api/hub/projects", Some(body))
            .await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn init_project(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/project/init", project_id);
        let res = self
            .request_json(
                profile_id,
                "POST",
                &path,
                Some(body.unwrap_or_else(|| json!({}))),
            )
            .await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn remove_project(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/projects/{}", encode_segment(project_id));
        let res = self.request_json(profile_id, "DELETE", &path, None).await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn activate_project(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/projects/{}/activate", encode_segment(project_id));
        let res = self
            .request_json(profile_id, "POST", &path, Some(json!({})))
            .await?;
        self.select_project(
            Some(self.effective_profile_id(profile_id)),
            Some(project_id.to_string()),
        );
        Ok(res)
    }

    pub async fn get_project_config(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/project", project_id);
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn update_project_config(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        patch: Value,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/project", project_id);
        self.request_json(profile_id, "PATCH", &path, Some(patch))
            .await
    }

    pub async fn list_branches(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/project/branches", project_id);
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn fetch_branches(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/project/branches/fetch", project_id);
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    pub async fn create_branch(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        name: &str,
        from_ref: Option<&str>,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/project/branches/create", project_id);
        let mut body = json!({ "name": name });
        if let Some(base) = from_ref
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("from".into(), Value::String(base.to_string()));
        }
        self.request_json(profile_id, "POST", &path, Some(body))
            .await
    }

    pub async fn checkout_branch(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        branch: &str,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/project/branches/checkout", project_id);
        self.request_json(profile_id, "POST", &path, Some(json!({ "branch": branch })))
            .await
    }

    pub async fn list_skills(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/skills", project_id);
        self.request_json(profile_id, "GET", &path, None).await
    }

    // -------------------------------------------------------------------------
    // Tasks CRUD, Pinning, Closing, Reopening & Deleting
    // -------------------------------------------------------------------------

    pub async fn list_tasks(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Result<Value, String> {
        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let proj = project_id.to_string();
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.list_tasks(&proj).await })
            .await?;
        res.map_err(|e| e.to_string())
    }

    pub async fn get_task_detail(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let proj = project_id.to_string();
        let tid = task_id.to_string();
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.get_task_detail(&proj, &tid).await })
            .await?;
        res.map_err(|e| e.to_string())
    }

    pub async fn create_task(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        req: CreateTaskRequest,
    ) -> Result<Value, String> {
        let mut body = serde_json::Map::new();
        if let Some(title) = req.title.filter(|s| !s.trim().is_empty()) {
            body.insert("title".into(), Value::String(title));
        }
        if let Some(prompt) = req.prompt.filter(|s| !s.trim().is_empty()) {
            body.insert("initialPrompt".into(), Value::String(prompt));
        }
        if let Some(uw) = req.use_worktree {
            body.insert("useWorktree".into(), Value::Bool(uw));
        }
        if let Some(bm) = req.branch_mode {
            body.insert("branchMode".into(), Value::String(bm));
        }
        if let Some(bb) = req.base_branch {
            body.insert("baseBranch".into(), Value::String(bb));
        }
        if let Some(br) = req.branch {
            body.insert("branch".into(), Value::String(br));
        }
        if let Some(m) = req.mode {
            body.insert("mode".into(), Value::String(m));
        }
        if let Some(t) = req.target {
            body.insert("runnerOverride".into(), t);
        }
        if let Some(sk) = req.skill_name {
            body.insert("skillName".into(), Value::String(sk));
        }
        if let Some(att) = req.attachments {
            let staged_ids = extract_staged_attachment_ids(&att);
            if !staged_ids.is_empty() {
                body.insert("stagedAttachmentIds".into(), json!(staged_ids));
            }
        }
        if let Some(mns) = req.mentions {
            body.insert("mentions".into(), Value::Array(mns));
        }
        if let Some(hints) = req.paste_block_hints
            && !hints.is_empty()
        {
            body.insert("pasteBlockHints".into(), Value::Array(hints));
        }

        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let proj = project_id.to_string();
        let payload = Value::Object(body);
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.create_task(&proj, payload).await })
            .await?
            .map_err(|e| e.to_string())?;

        if let Some(new_id) = res
            .get("detail")
            .and_then(|d| d.get("state"))
            .and_then(|s| s.get("id"))
            .or_else(|| res.get("task").and_then(|t| t.get("id")))
            .or_else(|| res.get("id"))
            .and_then(Value::as_str)
        {
            self.select_task(
                Some(pid.clone()),
                Some(project_id.to_string()),
                Some(new_id.to_string()),
            );
        }
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn update_task_meta(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        patch: UpdateTaskMetaRequest,
    ) -> Result<Value, String> {
        let mut body = serde_json::Map::new();
        if let Some(t) = patch.title {
            body.insert("title".into(), Value::String(t));
        }
        if let Some(p) = patch.pinned {
            body.insert("pinned".into(), Value::Bool(p));
        }
        if let Some(m) = patch.mode {
            body.insert("mode".into(), Value::String(m));
        }
        if let Some(tgt) = patch.target {
            body.insert("target".into(), tgt);
        }
        let path = with_project_query(
            &format!("/api/tasks/{}", encode_segment(task_id)),
            project_id,
        );
        let res = self
            .request_json(profile_id, "PATCH", &path, Some(Value::Object(body)))
            .await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn pin_task(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        pinned: bool,
    ) -> Result<Value, String> {
        self.update_task_meta(
            profile_id,
            project_id,
            task_id,
            UpdateTaskMetaRequest {
                pinned: Some(pinned),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn close_task(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        discard_worktree: bool,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/close", encode_segment(task_id)),
            project_id,
        );
        let res = self
            .request_json(
                profile_id,
                "POST",
                &path,
                Some(json!({ "discardWorktree": discard_worktree })),
            )
            .await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn reopen_task(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/reopen", encode_segment(task_id)),
            project_id,
        );
        let res = self
            .request_json(profile_id, "POST", &path, Some(json!({})))
            .await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn delete_task(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}", encode_segment(task_id)),
            project_id,
        );
        let res = self.request_json(profile_id, "DELETE", &path, None).await?;
        let _ = self.clear_draft(profile_id, project_id, task_id);
        self.clear_diff_comments(profile_id, project_id, task_id);
        self.clear_preview_contexts(profile_id, project_id, task_id);
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let pid = self.effective_profile_id(profile_id);
            let rid = self.runtime_id_for_profile(&pid);
            ui.preview_status_by_task
                .remove(&(rid, project_id.to_string(), task_id.to_string()));
            if ui.navigation.selected_task_id.as_deref() == Some(task_id) {
                ui.navigation.selected_task_id = None;
                ui.navigation.right_panel_open = false;
                ui.navigation.selection_version += 1;
            }
        }
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn dismiss_attention(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/attention/dismiss", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    // -------------------------------------------------------------------------
    // Turns, Steering, Queueing, Cancellation & Elicitations
    // -------------------------------------------------------------------------

    pub async fn send_turn(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        req: SendTurnRequest,
    ) -> Result<Value, String> {
        let preview_contexts = self.list_preview_contexts(profile_id, project_id, task_id);
        let assembled_text = compose_turn_text_with_context(
            &req.text,
            req.plan_quotes.as_deref(),
            req.diff_comments.as_deref(),
            (!preview_contexts.is_empty()).then_some(preview_contexts.as_slice()),
        );
        let mut body = serde_json::Map::new();
        body.insert("text".into(), Value::String(assembled_text));
        if let Some(mode) = req.mode {
            body.insert("mode".into(), Value::String(mode));
        }
        if let Some(dm) = req.dispatch_mode {
            body.insert("dispatch".into(), Value::String(dm));
        }
        if let Some(target) = req.target {
            body.insert("runnerOverride".into(), target);
        }
        if let Some(skill) = req.skill_name {
            body.insert("skillName".into(), Value::String(skill));
        }
        if let Some(att) = req.attachments {
            let staged_ids = extract_staged_attachment_ids(&att);
            if !staged_ids.is_empty() {
                body.insert("stagedAttachmentIds".into(), json!(staged_ids));
            }
        }
        if let Some(mns) = req.mentions {
            body.insert("mentions".into(), Value::Array(mns));
        }
        if let Some(hints) = req.paste_block_hints
            && !hints.is_empty()
        {
            body.insert("pasteBlockHints".into(), Value::Array(hints));
        }

        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let proj = project_id.to_string();
        let tid = task_id.to_string();
        let payload = Value::Object(body);
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.send_turn(&proj, &tid, payload).await })
            .await?;
        let ok = res.map_err(|e| e.to_string())?;
        if !preview_contexts.is_empty() {
            self.clear_preview_contexts(profile_id, project_id, task_id);
        }
        Ok(ok)
    }

    pub async fn consult_task(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        req: ConsultTaskRequest,
    ) -> Result<Value, String> {
        let mut body = serde_json::Map::new();
        body.insert("question".into(), Value::String(req.question));
        if let Some(target) = req.target {
            body.insert("target".into(), target);
        }
        if let Some(att) = req.attachments {
            let staged_ids = extract_staged_attachment_ids(&att);
            if !staged_ids.is_empty() {
                body.insert("stagedAttachmentIds".into(), json!(staged_ids));
            }
        }
        if let Some(mns) = req.mentions {
            body.insert("mentions".into(), Value::Array(mns));
        }
        let path = with_project_query(
            &format!("/api/tasks/{}/consult", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "POST", &path, Some(Value::Object(body)))
            .await
    }

    /// Reads local files from disk and stages them as task attachments on either the local
    /// in-process Hub (zero network hop via `stage_upload_in_hub`) or a remote Hub via
    /// `POST /api/uploads` multipart upload.
    pub async fn upload_attachments(
        &self,
        profile_id: Option<&str>,
        paths: &[PathBuf],
    ) -> Result<Vec<AttachmentMeta>, String> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        if paths.len() > MAX_ATTACHMENTS_PER_ITEM {
            return Err(format!("单次最多上传 {MAX_ATTACHMENTS_PER_ITEM} 个附件"));
        }

        let mut loaded: Vec<(String, Vec<u8>)> = Vec::with_capacity(paths.len());
        let mut total_bytes: usize = 0;
        for path in paths {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment")
                .to_string();
            let meta = std::fs::metadata(path).map_err(|e| format!("无法读取附件 {name}：{e}"))?;
            if !meta.is_file() {
                return Err(format!("所选路径不是普通文件：{name}"));
            }
            let len = usize::try_from(meta.len()).unwrap_or(usize::MAX);
            if len > MAX_ATTACHMENT_BYTES {
                return Err(format!(
                    "附件 {name} 超过单文件大小上限（{} MB）",
                    MAX_ATTACHMENT_BYTES / (1024 * 1024)
                ));
            }
            total_bytes = total_bytes.saturating_add(len);
            if total_bytes > MAX_ATTACHMENT_TOTAL_BYTES {
                return Err(format!(
                    "附件总大小超过上限（{} MB）",
                    MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024)
                ));
            }
            let bytes = std::fs::read(path).map_err(|e| format!("读取附件 {name} 失败：{e}"))?;
            loaded.push((name, bytes));
        }

        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let hub_dir = self.inner.local_hub.hub_dir().to_path_buf();
            let inputs: Vec<StageUploadInput> = loaded
                .into_iter()
                .map(|(name, bytes)| StageUploadInput { name, bytes })
                .collect();
            self.inner
                .local_hub
                .run_on_hub(async move {
                    tokio::task::spawn_blocking(move || stage_upload_in_hub(&hub_dir, &inputs))
                        .await
                        .map_err(|e| format!("附件暂存任务异常：{e}"))?
                        .map_err(|e| e.message)
                })
                .await?
        } else {
            let remote = self
                .resolve_remote_transport(&pid)
                .map_err(|e| e.to_string())?;
            let multipart_files: Vec<(String, Option<String>, Vec<u8>)> = loaded
                .into_iter()
                .map(|(name, bytes)| (name, None, bytes))
                .collect();
            let val = self
                .inner
                .local_hub
                .run_on_hub(async move {
                    remote
                        .upload_multipart("/api/uploads", &multipart_files)
                        .await
                })
                .await?
                .map_err(|e| e.to_string())?;
            let atts = val
                .get("attachments")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new()));
            serde_json::from_value::<Vec<AttachmentMeta>>(atts)
                .map_err(|e| format!("解析远端上传结果失败：{e}"))
        }
    }

    pub async fn steer_turn(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        text: impl Into<String>,
    ) -> Result<Value, String> {
        self.send_turn(
            profile_id,
            project_id,
            task_id,
            SendTurnRequest {
                text: text.into(),
                dispatch_mode: Some("steer".to_string()),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn queue_turn(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        text: impl Into<String>,
    ) -> Result<Value, String> {
        self.send_turn(
            profile_id,
            project_id,
            task_id,
            SendTurnRequest {
                text: text.into(),
                dispatch_mode: Some("queue".to_string()),
                ..Default::default()
            },
        )
        .await
    }

    pub async fn drain_queue(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/queue/drain", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    pub async fn clear_queue(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/queue", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "DELETE", &path, None).await
    }

    pub async fn cancel_run(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let proj = project_id.to_string();
        let tid = task_id.to_string();
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.cancel_run(&proj, &tid).await })
            .await?;
        res.map_err(|e| e.to_string())
    }

    pub async fn retry_task(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/retry", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    pub async fn list_elicitations(&self, profile_id: Option<&str>) -> Result<Value, String> {
        self.request_json(profile_id, "GET", "/api/runs/elicitations", None)
            .await
    }

    pub async fn answer_elicitation(&self, req: AnswerElicitationRequest) -> Result<Value, String> {
        let mut body = json!({ "action": req.action });
        if let Some(content) = req.content
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("content".into(), content);
        }
        let pid = self.effective_profile_id(req.profile_id.as_deref());
        let transport = self.resolve_transport(&pid)?;
        let run_id = req.run_id;
        let elicitation_id = req.elicitation_id;
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move {
                transport
                    .resolve_elicitation(&run_id, &elicitation_id, body)
                    .await
            })
            .await?;
        res.map_err(|e| e.to_string())
    }

    /// Alias for [`Self::answer_elicitation`] used by Wave 5B chat/elicitation views.
    pub async fn resolve_elicitation(
        &self,
        req: AnswerElicitationRequest,
    ) -> Result<Value, String> {
        self.answer_elicitation(req).await
    }

    // -------------------------------------------------------------------------
    // Diff, Checks, Delivery, Worktree, Rewind, Handoff, Promote & Plan
    // -------------------------------------------------------------------------

    pub async fn get_task_diff(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let proj = project_id.to_string();
        let tid = task_id.to_string();
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.get_task_diff(&proj, &tid).await })
            .await?;
        res.map_err(|e| e.to_string())
    }

    pub async fn get_task_diff_scoped(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        scope: Option<&str>,
        commit: Option<&str>,
    ) -> Result<Value, String> {
        let mut base = format!("/api/tasks/{}/diff", encode_segment(task_id));
        let mut sep = '?';
        if let Some(s) = scope.map(str::trim).filter(|s| !s.is_empty()) {
            base.push(sep);
            base.push_str("scope=");
            base.push_str(&encode_query(s));
            sep = '&';
        }
        if let Some(c) = commit.map(str::trim).filter(|s| !s.is_empty()) {
            base.push(sep);
            base.push_str("commit=");
            base.push_str(&encode_query(c));
        }
        let path = with_project_query(&base, project_id);
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn get_worktree_overlaps(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query("/api/worktrees/overlaps", project_id);
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn get_check_log(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        check_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!(
                "/api/tasks/{}/checks/{}/log",
                encode_segment(task_id),
                encode_segment(check_id)
            ),
            project_id,
        );
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn get_task_run_trace(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        run_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!(
                "/api/tasks/{}/runs/{}/trace",
                encode_segment(task_id),
                encode_segment(run_id)
            ),
            project_id,
        );
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn get_task_diff_file(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        file_path: &str,
    ) -> Result<Value, String> {
        let base = format!(
            "/api/tasks/{}/diff/file?path={}",
            encode_segment(task_id),
            encode_query(file_path)
        );
        let path = with_project_query(&base, project_id);
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn run_checks(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let proj = project_id.to_string();
        let tid = task_id.to_string();
        let payload = body.unwrap_or_else(|| json!({}));
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.run_checks(&proj, &tid, payload).await })
            .await?;
        res.map_err(|e| e.to_string())
    }

    pub async fn deliver_task(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        action: &str,
        body: Value,
    ) -> Result<Value, String> {
        let pid = self.effective_profile_id(profile_id);
        let transport = self.resolve_transport(&pid)?;
        let proj = project_id.to_string();
        let tid = task_id.to_string();
        let act = action.to_string();
        let res = self
            .inner
            .local_hub
            .run_on_hub(async move { transport.deliver_task(&proj, &tid, &act, body).await })
            .await?;
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        res.map_err(|e| e.to_string())
    }

    pub async fn deliver_suggest(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        self.deliver_task(profile_id, project_id, task_id, "suggest", json!({}))
            .await
    }

    pub async fn deliver_merge(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        body: Value,
    ) -> Result<Value, String> {
        self.deliver_task(profile_id, project_id, task_id, "merge", body)
            .await
    }

    pub async fn deliver_squash_merge(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        commit_message: Option<&str>,
    ) -> Result<Value, String> {
        let mut body = json!({ "strategy": "squash" });
        if let Some(msg) = commit_message
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("commitMessage".into(), Value::String(msg.to_string()));
        }
        self.deliver_merge(profile_id, project_id, task_id, body)
            .await
    }

    pub async fn deliver_commit(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        commit_message: Option<&str>,
    ) -> Result<Value, String> {
        let mut body = json!({});
        if let Some(msg) = commit_message
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("commitMessage".into(), Value::String(msg.to_string()));
        }
        self.deliver_task(profile_id, project_id, task_id, "commit", body)
            .await
    }

    pub async fn deliver_pr(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        body: Value,
    ) -> Result<Value, String> {
        self.deliver_task(profile_id, project_id, task_id, "pr", body)
            .await
    }

    pub async fn deliver_push(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        self.deliver_task(profile_id, project_id, task_id, "push", json!({}))
            .await
    }

    pub async fn deliver_sync_pr(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        self.deliver_task(profile_id, project_id, task_id, "sync-pr", json!({}))
            .await
    }

    pub async fn sync_worktree(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/worktree/sync", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    pub async fn rollback_worktree(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        commit_hash: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/worktree/rollback", encode_segment(task_id)),
            project_id,
        );
        self.request_json(
            profile_id,
            "POST",
            &path,
            Some(json!({ "commitHash": commit_hash })),
        )
        .await
    }

    pub async fn cleanup_worktree(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/worktree/cleanup", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    pub async fn preview_rewind(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        message_id: &str,
    ) -> Result<Value, String> {
        let base = format!(
            "/api/tasks/{}/rewind/preview?messageId={}",
            encode_segment(task_id),
            encode_query(message_id)
        );
        let path = with_project_query(&base, project_id);
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn execute_rewind(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        req: RewindExecuteRequest,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/rewind", encode_segment(task_id)),
            project_id,
        );
        let res = self
            .request_json(
                profile_id,
                "POST",
                &path,
                Some(json!({ "messageId": req.message_id, "mode": req.mode })),
            )
            .await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn undo_rewind(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        backup_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/rewind/undo", encode_segment(task_id)),
            project_id,
        );
        let res = self
            .request_json(
                profile_id,
                "POST",
                &path,
                Some(json!({ "backupId": backup_id })),
            )
            .await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    pub async fn preview_handoff(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/handoff/preview", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn execute_handoff(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        body: Value,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/handoff", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "POST", &path, Some(body))
            .await
    }

    pub async fn promote_task(
        &self,
        profile_id: Option<&str>,
        task_id: &str,
        body: Value,
    ) -> Result<Value, String> {
        let path = format!("/api/tasks/{}/promote", encode_segment(task_id));
        let res = self
            .request_json(profile_id, "POST", &path, Some(body))
            .await?;
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(res)
    }

    /// Promotes a general conversation to either a same-device or cross-device project:
    /// - Same device: delegates directly to `POST /api/tasks/:id/promote`.
    /// - Cross device: `POST /api/tasks/:id/promote-bundle` on source ->
    ///   `POST /api/tasks/import-promoted` on target ->
    ///   `POST /api/tasks/:id/record-promotion` on source with `profileId` & `expectedSourceRevision`.
    pub async fn promote_general_task_across_devices(
        &self,
        source_profile_id: Option<&str>,
        source_task_id: &str,
        target_profile_id: Option<&str>,
        target_project_id: &str,
        target_project_name: &str,
        payload: Value,
    ) -> Result<Value, String> {
        let src_pid = self.effective_profile_id(source_profile_id);
        let dst_pid = self.effective_profile_id(target_profile_id);

        if src_pid == dst_pid {
            let res = self
                .promote_task(Some(&src_pid), source_task_id, payload)
                .await?;
            if let Some(new_tid) = res
                .get("detail")
                .and_then(|d| d.get("state"))
                .and_then(|s| s.get("id"))
                .or_else(|| res.get("taskId"))
                .and_then(Value::as_str)
            {
                self.select_task(
                    Some(dst_pid),
                    Some(target_project_id.to_string()),
                    Some(new_tid.to_string()),
                );
            }
            return Ok(res);
        }

        // 1. Export portable bundle from source general workspace
        let bundle_path = with_project_query(
            &format!(
                "/api/tasks/{}/promote-bundle",
                encode_segment(source_task_id)
            ),
            mgs_protocol::GENERAL_WORKSPACE_ID,
        );
        let title_override = payload
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let bundle_req = match title_override {
            Some(t) => json!({ "title": t }),
            None => json!({}),
        };
        let bundle = self
            .request_json(Some(&src_pid), "POST", &bundle_path, Some(bundle_req))
            .await?;

        // 2. Import promoted task into target device project
        let mut import_body = serde_json::Map::new();
        import_body.insert(
            "title".into(),
            Value::String(
                bundle
                    .get("title")
                    .and_then(Value::as_str)
                    .or(title_override)
                    .unwrap_or("转入任务")
                    .to_string(),
            ),
        );
        for key in [
            "planMarkdown",
            "compactedSummary",
            "handoffMarkdown",
            "systemNotice",
        ] {
            if let Some(v) = bundle.get(key)
                && !v.is_null()
            {
                import_body.insert(key.into(), v.clone());
            }
        }
        for key in [
            "useWorktree",
            "branchMode",
            "branch",
            "branchSource",
            "baseBranch",
            "initialPrompt",
            "runnerOverride",
        ] {
            if let Some(v) = payload.get(key)
                && !v.is_null()
            {
                import_body.insert(key.into(), v.clone());
            }
        }

        let import_path = with_project_query("/api/tasks/import-promoted", target_project_id);
        let imported = self
            .request_json(
                Some(&dst_pid),
                "POST",
                &import_path,
                Some(Value::Object(import_body)),
            )
            .await?;

        let target_task_id = imported
            .get("detail")
            .and_then(|d| d.get("state"))
            .and_then(|s| s.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let target_task_title = imported
            .get("detail")
            .and_then(|d| d.get("state"))
            .and_then(|s| s.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("转入任务")
            .to_string();

        // 3. Finalize & record cross-device promotion link on source general task
        if !target_task_id.is_empty() {
            let mut rec_body = json!({
                "projectId": target_project_id,
                "projectName": target_project_name,
                "targetTaskId": target_task_id,
                "targetTaskTitle": target_task_title,
                "closeSource": payload.get("closeSource").and_then(Value::as_bool).unwrap_or(true),
                "profileId": dst_pid,
            });
            if let Some(rev) = bundle.get("sourceRevision").and_then(Value::as_u64)
                && let Some(obj) = rec_body.as_object_mut()
            {
                obj.insert("expectedSourceRevision".into(), json!(rev));
            }
            let rec_path = with_project_query(
                &format!(
                    "/api/tasks/{}/record-promotion",
                    encode_segment(source_task_id)
                ),
                mgs_protocol::GENERAL_WORKSPACE_ID,
            );
            let _ = self
                .request_json(Some(&src_pid), "POST", &rec_path, Some(rec_body))
                .await;
            self.select_task(
                Some(dst_pid.clone()),
                Some(target_project_id.to_string()),
                Some(target_task_id),
            );
        }

        if self.is_local_profile(&src_pid) || self.is_local_profile(&dst_pid) {
            let _ = self.refresh_local_snapshot().await;
        }
        Ok(imported)
    }

    pub async fn get_task_plan(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/plan", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn update_task_plan(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        markdown: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/plan", encode_segment(task_id)),
            project_id,
        );
        self.request_json(
            profile_id,
            "PUT",
            &path,
            Some(json!({ "markdown": markdown })),
        )
        .await
    }

    pub async fn get_context_preview(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/context/preview", encode_segment(task_id)),
            project_id,
        );
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn list_task_files(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        query: Option<&str>,
    ) -> Result<Value, String> {
        let base = if let Some(q) = query.filter(|s| !s.trim().is_empty()) {
            format!(
                "/api/tasks/{}/files?q={}",
                encode_segment(task_id),
                encode_query(q)
            )
        } else {
            format!("/api/tasks/{}/files", encode_segment(task_id))
        };
        let path = with_project_query(&base, project_id);
        self.request_json(profile_id, "GET", &path, None).await
    }

    pub async fn update_review_finding_disposition(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
        finding_id: &str,
        disposition: &str,
    ) -> Result<Value, String> {
        let path = with_project_query(
            &format!("/api/tasks/{}/review-findings", encode_segment(task_id)),
            project_id,
        );
        self.request_json(
            profile_id,
            "PATCH",
            &path,
            Some(json!({
                "findingId": finding_id,
                "disposition": disposition,
            })),
        )
        .await
    }

    // -------------------------------------------------------------------------
    // Settings: Preferences, MCP, Models, Nodes, Feishu, Mobile Export
    // -------------------------------------------------------------------------

    #[must_use]
    pub fn get_app_preferences(&self) -> DesktopAppPreferencesView {
        let cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        build_app_preferences_view(&cfg)
    }

    pub async fn update_app_preferences(
        &self,
        input: UpdateAppPreferencesInput,
    ) -> Result<UpdateAppPreferencesResponse, String> {
        let (view, lang_opt, webhook_opt) = {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            apply_preferences_update(&mut cfg, input)?;
            save_config(&self.inner.config_dir, &cfg)?;
            (
                build_app_preferences_view(&cfg),
                cfg.output_language.clone(),
                cfg.webhook.clone(),
            )
        };

        // Sync directly to in-process local Hub with zero HTTP hop.
        let mut sync = AppSyncReport::default();
        if lang_opt.is_some() || webhook_opt.is_some() {
            let mut body = serde_json::Map::new();
            if let Some(lang) = lang_opt {
                body.insert("outputLanguage".into(), Value::String(lang));
            }
            if let Some(wh) = webhook_opt {
                let mut notif = serde_json::Map::new();
                notif.insert("webhookEnabled".into(), Value::Bool(wh.enabled));
                if !wh.webhook_url.is_empty() {
                    notif.insert("webhookUrl".into(), Value::String(wh.webhook_url));
                }
                if !wh.public_base_url.is_empty() {
                    notif.insert("publicBaseUrl".into(), Value::String(wh.public_base_url));
                }
                body.insert("notifications".into(), Value::Object(notif));
            }
            let transport = self.inner.local_hub.transport().clone();
            let payload = Value::Object(body);
            let local_payload = payload.clone();
            match self
                .inner
                .local_hub
                .run_on_hub(async move {
                    transport
                        .http_json_request("PUT", "/api/hub/preferences", Some(local_payload))
                        .await
                })
                .await
            {
                Ok(Ok(_)) => sync.synced_count += 1,
                Ok(Err(err)) => sync.failed_profiles.push(format!("local: {err}")),
                Err(err) => sync.failed_profiles.push(format!("local: {err}")),
            }

            // Fan-out to all online joined remote devices.
            let remote_targets: Vec<(String, String)> = self
                .list_profiles()
                .into_iter()
                .filter(|p| {
                    !p.is_in_process_local
                        && p.include_in_workspace
                        && p.connection_status == ConnectionStatus::Online
                })
                .map(|p| (p.id, p.name))
                .collect();
            for (pid, pname) in remote_targets {
                match self
                    .request_json(
                        Some(&pid),
                        "PUT",
                        "/api/hub/preferences",
                        Some(payload.clone()),
                    )
                    .await
                {
                    Ok(_) => sync.synced_count += 1,
                    Err(err) => sync.failed_profiles.push(format!("{pname}: {err}")),
                }
            }
        }

        self.notify_ui_changed("app_preferences_updated");
        Ok(UpdateAppPreferencesResponse {
            preferences: view,
            sync,
        })
    }

    pub async fn test_notification_webhook(
        &self,
        profile_id: Option<&str>,
        webhook_url: &str,
        public_base_url: Option<&str>,
    ) -> Result<Value, String> {
        let mut body = json!({ "webhookUrl": webhook_url });
        if let Some(pub_url) = public_base_url
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("publicBaseUrl".into(), Value::String(pub_url.to_string()));
        }
        self.request_json(
            profile_id,
            "POST",
            "/api/hub/notifications/test",
            Some(body),
        )
        .await
    }

    #[must_use]
    pub fn list_mcp_servers(&self) -> DesktopMcpListResponse {
        let file = load_desktop_mcp(&self.inner.config_dir);
        DesktopMcpListResponse {
            managed: file.managed,
            servers: file.servers.iter().map(sanitize_mcp_server).collect(),
            sync: None,
        }
    }

    pub async fn upsert_mcp_server(
        &self,
        input: UpsertDesktopMcpServerInput,
    ) -> Result<DesktopMcpListResponse, String> {
        let mut file = load_desktop_mcp(&self.inner.config_dir);
        let server = upsert_desktop_mcp(&mut file, input)?;
        save_desktop_mcp(&self.inner.config_dir, &file)?;

        // Also mirror into in-process local Hub MCP registry.
        let mut sync = AppSyncReport::default();
        let mut body = serde_json::Map::new();
        body.insert("id".into(), Value::String(server.id.clone()));
        body.insert("name".into(), Value::String(server.name.clone()));
        body.insert("transport".into(), Value::String(server.transport.clone()));
        body.insert("enabled".into(), Value::Bool(server.enabled));
        if let Some(cmd) = &server.command {
            body.insert("command".into(), Value::String(cmd.clone()));
        }
        if !server.args.is_empty() {
            body.insert("args".into(), json!(server.args));
        }
        if let Some(cwd) = &server.cwd {
            body.insert("cwd".into(), Value::String(cwd.clone()));
        }
        if !server.env.is_empty() {
            body.insert("env".into(), json!(server.env));
        }
        if let Some(url) = &server.url {
            body.insert("url".into(), Value::String(url.clone()));
        }
        if !server.headers.is_empty() {
            body.insert("headers".into(), json!(server.headers));
        }
        let path = "/api/hub/mcp".to_string();
        let transport = self.inner.local_hub.transport().clone();
        let payload = Value::Object(body);
        let should_sync_profile = |pid: &str| -> bool {
            server.scope != "selected" || server.target_profile_ids.iter().any(|t| t == pid)
        };
        if should_sync_profile(&self.inner.local_profile_id) {
            let local_payload = payload.clone();
            let local_path = path.clone();
            match self
                .inner
                .local_hub
                .run_on_hub(async move {
                    transport
                        .http_json_request("PUT", &local_path, Some(local_payload))
                        .await
                })
                .await
            {
                Ok(Ok(_)) => sync.synced_count += 1,
                Ok(Err(err)) => sync.failed_profiles.push(format!("local: {err}")),
                Err(err) => sync.failed_profiles.push(format!("local: {err}")),
            }
        }
        let remote_targets: Vec<(String, String)> = self
            .list_profiles()
            .into_iter()
            .filter(|p| {
                !p.is_in_process_local
                    && p.include_in_workspace
                    && p.connection_status == ConnectionStatus::Online
                    && should_sync_profile(&p.id)
            })
            .map(|p| (p.id, p.name))
            .collect();
        for (pid, pname) in remote_targets {
            match self
                .request_json(Some(&pid), "PUT", &path, Some(payload.clone()))
                .await
            {
                Ok(_) => sync.synced_count += 1,
                Err(err) => sync.failed_profiles.push(format!("{pname}: {err}")),
            }
        }

        self.notify_ui_changed("mcp_upserted");
        Ok(DesktopMcpListResponse {
            managed: file.managed,
            servers: file.servers.iter().map(sanitize_mcp_server).collect(),
            sync: Some(sync),
        })
    }

    pub async fn delete_mcp_server(
        &self,
        server_id: &str,
    ) -> Result<DesktopMcpListResponse, String> {
        let mut file = load_desktop_mcp(&self.inner.config_dir);
        let _ = delete_desktop_mcp(&mut file, server_id);
        save_desktop_mcp(&self.inner.config_dir, &file)?;

        let mut sync = AppSyncReport::default();
        let path = format!("/api/hub/mcp/{}", encode_segment(server_id));
        let transport = self.inner.local_hub.transport().clone();
        let local_path = path.clone();
        match self
            .inner
            .local_hub
            .run_on_hub(async move {
                transport
                    .http_json_request("DELETE", &local_path, None)
                    .await
            })
            .await
        {
            Ok(Ok(_)) => sync.synced_count += 1,
            Ok(Err(TransportError::RemoteError { status: 404, .. })) => sync.synced_count += 1,
            Ok(Err(err)) => sync.failed_profiles.push(format!("local: {err}")),
            Err(err) => sync.failed_profiles.push(format!("local: {err}")),
        }
        let remote_targets: Vec<(String, String)> = self
            .list_profiles()
            .into_iter()
            .filter(|p| {
                !p.is_in_process_local
                    && p.include_in_workspace
                    && p.connection_status == ConnectionStatus::Online
            })
            .map(|p| (p.id, p.name))
            .collect();
        for (pid, pname) in remote_targets {
            match self.request_json(Some(&pid), "DELETE", &path, None).await {
                Ok(_) => sync.synced_count += 1,
                Err(err) if err.contains("404") || err.contains("未找到") => {
                    sync.synced_count += 1
                }
                Err(err) => sync.failed_profiles.push(format!("{pname}: {err}")),
            }
        }

        self.notify_ui_changed("mcp_deleted");
        Ok(DesktopMcpListResponse {
            managed: file.managed,
            servers: file.servers.iter().map(sanitize_mcp_server).collect(),
            sync: Some(sync),
        })
    }

    pub async fn test_mcp_server(
        &self,
        profile_id: Option<&str>,
        server_id: &str,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/mcp/{}/test", encode_segment(server_id));
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    pub async fn list_models(&self, profile_id: Option<&str>) -> Result<Value, String> {
        let state = self
            .request_json(profile_id, "GET", "/api/hub/state?scope=local", None)
            .await?;
        let default_target = self
            .get_default_model_target()
            .map(|(h, m)| json!({ "harness": h, "model": m }))
            .unwrap_or(Value::Null);
        Ok(json!({
            "harnesses": state.get("harnesses").cloned().unwrap_or_else(|| json!([])),
            "modelVisibility": state.get("modelVisibility").cloned().unwrap_or(Value::Null),
            "activeCooldowns": state.get("activeCooldowns").cloned().unwrap_or_else(|| json!([])),
            "poolCooldowns": state.get("poolCooldowns").cloned().unwrap_or_else(|| json!([])),
            "defaultTarget": default_target,
        }))
    }

    pub async fn update_model_visibility(
        &self,
        profile_id: Option<&str>,
        model_visibility: Value,
    ) -> Result<Value, String> {
        self.request_json(
            profile_id,
            "PUT",
            "/api/hub/preferences",
            Some(json!({ "modelVisibility": model_visibility })),
        )
        .await
    }

    pub async fn refresh_harnesses(&self, profile_id: Option<&str>) -> Result<Value, String> {
        self.request_json(
            profile_id,
            "POST",
            "/api/hub/harnesses/refresh",
            Some(json!({})),
        )
        .await
    }

    pub async fn list_nodes(&self, profile_id: Option<&str>) -> Result<Value, String> {
        self.request_json(profile_id, "GET", "/api/hub/nodes", None)
            .await
    }

    pub async fn create_node_token(
        &self,
        profile_id: Option<&str>,
        body: Value,
    ) -> Result<Value, String> {
        self.request_json(profile_id, "POST", "/api/hub/nodes", Some(body))
            .await
    }

    pub async fn delete_node(
        &self,
        profile_id: Option<&str>,
        node_id: &str,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/nodes/{}", encode_segment(node_id));
        self.request_json(profile_id, "DELETE", &path, None).await
    }

    #[must_use]
    pub fn get_feishu_settings(&self) -> FeishuSettingsView {
        self.inner.local_hub.feishu().get_settings()
    }

    pub async fn update_feishu_settings(
        &self,
        update: FeishuSettingsUpdate,
    ) -> Result<FeishuSettingsView, String> {
        if let Some(ref secret) = update.app_secret
            && !secret.trim().is_empty()
        {
            let _ = self
                .inner
                .secrets
                .store_feishu_secret(&self.inner.config_dir, secret);
        } else if update.clear_secret == Some(true) {
            let _ = self
                .inner
                .secrets
                .delete_feishu_secret(&self.inner.config_dir);
        }
        let feishu = self.inner.local_hub.feishu().clone();
        let view = self
            .inner
            .local_hub
            .run_on_hub(async move { feishu.update(update).await.map_err(|e| e.message) })
            .await??;
        self.notify_ui_changed("feishu_updated");
        Ok(view)
    }

    pub async fn test_feishu(&self) -> Result<(), String> {
        let feishu = self.inner.local_hub.feishu().clone();
        self.inner
            .local_hub
            .run_on_hub(async move { feishu.send_test().await.map_err(|e| e.message) })
            .await?
    }

    pub fn clear_feishu_focus(&self, expected_task_id: Option<&str>) -> Result<(), String> {
        self.inner
            .local_hub
            .feishu()
            .clear_focus(expected_task_id)
            .map_err(|e| e.message)?;
        self.notify_ui_changed("feishu_focus_cleared");
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Per-Device Operational Controls & Scoped Provision/Upgrade Logs
    // -------------------------------------------------------------------------

    #[must_use]
    pub fn device_op_state(&self, profile_id: &str) -> DeviceOpState {
        self.inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .device_ops
            .get(profile_id)
            .cloned()
            .unwrap_or_default()
    }

    pub fn append_device_op_log(&self, profile_id: &str, line: String, stream: &str) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let entry = ui.device_ops.entry(profile_id.to_string()).or_default();
            let formatted = if stream == "stderr" {
                format!("[err] {line}")
            } else {
                line
            };
            entry.logs.push(formatted);
            if entry.logs.len() > 200 {
                let drop_n = entry.logs.len() - 200;
                entry.logs.drain(0..drop_n);
            }
        }
        self.notify_ui_changed("device_op_log");
    }

    fn set_device_op_status(
        &self,
        profile_id: &str,
        busy: bool,
        status: Option<String>,
        error: Option<String>,
        clear_logs: bool,
    ) {
        {
            let mut ui = self
                .inner
                .ui_state
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let entry = ui.device_ops.entry(profile_id.to_string()).or_default();
            entry.busy = busy;
            entry.status = status;
            entry.error = error;
            if clear_logs {
                entry.logs.clear();
            }
        }
        self.notify_ui_changed("device_op_status");
    }

    pub async fn restart_hub(&self, profile_id: &str) -> Result<Value, String> {
        self.set_device_op_status(
            profile_id,
            true,
            Some("正在重启 Hub 服务…".to_string()),
            None,
            false,
        );
        self.append_device_op_log(profile_id, "POST /api/hub/restart".to_string(), "stdout");
        let res = if self.is_local_profile(profile_id) {
            self.refresh_local_snapshot()
                .await
                .map(|()| json!({ "ok": true, "mode": "in_process_refreshed" }))
        } else {
            self.request_json(
                Some(profile_id),
                "POST",
                "/api/hub/restart",
                Some(json!({})),
            )
            .await
        };
        match &res {
            Ok(_) => {
                self.append_device_op_log(profile_id, "重启指令已发送完成。".to_string(), "stdout");
                self.set_device_op_status(
                    profile_id,
                    false,
                    Some("重启完成".to_string()),
                    None,
                    false,
                );
            }
            Err(err) => {
                self.append_device_op_log(profile_id, err.clone(), "stderr");
                self.set_device_op_status(profile_id, false, None, Some(err.clone()), false);
            }
        }
        res
    }

    pub async fn upgrade_device_runtime(&self, profile_id: &str) -> Result<Value, String> {
        if self.is_local_profile(profile_id) {
            return Err("本机内嵌服务随桌面端同步，无需单独升级".to_string());
        }
        self.set_device_op_status(
            profile_id,
            true,
            Some("正在升级远端 Hub 服务…".to_string()),
            None,
            true,
        );
        self.append_device_op_log(profile_id, "POST /api/hub/upgrade".to_string(), "stdout");
        let res = self
            .request_json(
                Some(profile_id),
                "POST",
                "/api/hub/upgrade",
                Some(json!({})),
            )
            .await;
        match &res {
            Ok(val) => {
                if let Some(msg) = val.get("message").and_then(Value::as_str) {
                    self.append_device_op_log(profile_id, msg.to_string(), "stdout");
                }
                self.set_device_op_status(
                    profile_id,
                    false,
                    Some("升级完成，正在等待服务恢复".to_string()),
                    None,
                    false,
                );
                let _ = self.refresh_workspace().await;
            }
            Err(err) => {
                self.append_device_op_log(profile_id, err.clone(), "stderr");
                self.set_device_op_status(profile_id, false, None, Some(err.clone()), false);
            }
        }
        res
    }

    pub async fn set_remote_terminal_allowed(
        &self,
        profile_id: &str,
        allow_remote: bool,
    ) -> Result<Value, String> {
        self.request_json(
            Some(profile_id),
            "PUT",
            "/api/hub/preferences",
            Some(json!({ "terminal": { "allowRemote": allow_remote } })),
        )
        .await
    }

    pub fn set_wsl_keepalive_enabled(&self, profile_id: &str, enabled: bool) -> Result<(), String> {
        {
            let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
            let Some(prof) = cfg.profiles.iter_mut().find(|p| p.id == profile_id) else {
                return Err(format!("未找到设备配置: {profile_id}"));
            };
            prof.wsl_keepalive_enabled = enabled;
            save_config(&self.inner.config_dir, &cfg)?;
        }
        self.notify_ui_changed("wsl_keepalive_updated");
        Ok(())
    }

    pub async fn get_mobile_export_status(
        &self,
        profile_id: Option<&str>,
    ) -> Result<Value, String> {
        self.request_json(profile_id, "GET", "/api/hub/node-export", None)
            .await
    }

    pub async fn reload_mobile_export(&self, profile_id: Option<&str>) -> Result<Value, String> {
        self.request_json(
            profile_id,
            "POST",
            "/api/hub/node-export/reload",
            Some(json!({})),
        )
        .await
    }

    pub async fn get_mobile_status(&self, profile_id: Option<&str>) -> Result<Value, String> {
        self.request_json(profile_id, "GET", "/api/hub/mobile/status", None)
            .await
    }

    pub async fn create_mobile_invite(
        &self,
        profile_id: Option<&str>,
        body: Value,
    ) -> Result<Value, String> {
        self.request_json(profile_id, "POST", "/api/hub/mobile/invites", Some(body))
            .await
    }

    pub async fn approve_mobile_invite(
        &self,
        profile_id: Option<&str>,
        invite_id: &str,
        body: Value,
    ) -> Result<Value, String> {
        let path = format!(
            "/api/hub/mobile/invites/{}/approve",
            encode_segment(invite_id)
        );
        self.request_json(profile_id, "POST", &path, Some(body))
            .await
    }

    pub async fn reject_mobile_invite(
        &self,
        profile_id: Option<&str>,
        invite_id: &str,
    ) -> Result<Value, String> {
        let path = format!(
            "/api/hub/mobile/invites/{}/reject",
            encode_segment(invite_id)
        );
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    pub async fn revoke_mobile_client(
        &self,
        profile_id: Option<&str>,
        client_id: &str,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/mobile/clients/{}", encode_segment(client_id));
        self.request_json(profile_id, "DELETE", &path, None).await
    }

    pub async fn update_mobile_config(
        &self,
        profile_id: Option<&str>,
        body: Value,
    ) -> Result<Value, String> {
        self.request_json(profile_id, "PUT", "/api/hub/mobile/config", Some(body))
            .await
    }

    pub async fn test_mobile_bark(
        &self,
        profile_id: Option<&str>,
        body: Value,
    ) -> Result<Value, String> {
        self.request_json(profile_id, "POST", "/api/hub/mobile/bark/test", Some(body))
            .await
    }

    pub async fn save_and_reload_node_export(
        &self,
        profile_id: Option<&str>,
        hub_url: &str,
        node_id: &str,
        _token: &str,
    ) -> Result<Value, String> {
        let pid = self.effective_profile_id(profile_id);
        if self.is_local_profile(&pid) {
            let hub_dir = self.inner.local_hub.hub_dir().to_path_buf();
            let input = NodeExportConfigInput {
                hub_url: hub_url.to_string(),
                node_id: node_id.to_string(),
            };
            write_node_export_config(&input, Some(&hub_dir))
                .await
                .map_err(|e| e.message)?;
        }
        self.reload_mobile_export(profile_id).await
    }

    // -------------------------------------------------------------------------
    // Automations CRUD, Run & Preview
    // -------------------------------------------------------------------------

    pub async fn list_automations(&self, profile_id: Option<&str>) -> Result<Value, String> {
        self.request_json(profile_id, "GET", "/api/hub/automations", None)
            .await
    }

    pub async fn create_automation(
        &self,
        profile_id: Option<&str>,
        body: Value,
    ) -> Result<Value, String> {
        let res = self
            .request_json(profile_id, "POST", "/api/hub/automations", Some(body))
            .await?;
        self.notify_ui_changed("automation_created");
        Ok(res)
    }

    pub async fn update_automation(
        &self,
        profile_id: Option<&str>,
        rule_id: &str,
        body: Value,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/automations/{}", encode_segment(rule_id));
        let res = self
            .request_json(profile_id, "PUT", &path, Some(body))
            .await?;
        self.notify_ui_changed("automation_updated");
        Ok(res)
    }

    pub async fn delete_automation(
        &self,
        profile_id: Option<&str>,
        rule_id: &str,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/automations/{}", encode_segment(rule_id));
        let res = self.request_json(profile_id, "DELETE", &path, None).await?;
        self.notify_ui_changed("automation_deleted");
        Ok(res)
    }

    pub async fn run_automation_now(
        &self,
        profile_id: Option<&str>,
        rule_id: &str,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/automations/{}/run", encode_segment(rule_id));
        self.request_json(profile_id, "POST", &path, Some(json!({})))
            .await
    }

    pub async fn preview_automation(
        &self,
        profile_id: Option<&str>,
        body: Value,
    ) -> Result<Value, String> {
        self.request_json(
            profile_id,
            "POST",
            "/api/hub/automations/preview",
            Some(body),
        )
        .await
    }

    pub async fn get_automation_history(
        &self,
        profile_id: Option<&str>,
        rule_id: &str,
    ) -> Result<Value, String> {
        let path = format!("/api/hub/automations/{}/history", encode_segment(rule_id));
        self.request_json(profile_id, "GET", &path, None).await
    }

    // -------------------------------------------------------------------------
    // Deep-Link Routing, Tray/Hotkey/Single-Instance Handlers & OS Launchers
    // -------------------------------------------------------------------------

    pub fn route_deeplink(&self, raw_url: &str) -> Option<DeepLinkResolution> {
        let target = parse_mangosteen_deeplink(raw_url)?;
        let cfg = self
            .inner
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let sources: Vec<DeepLinkSourceSnapshot> = self
            .inner
            .registry
            .build_joined_source_snapshots(&cfg)
            .iter()
            .map(DeepLinkSourceSnapshot::from)
            .collect();
        let aliases = self.inner.registry.collect_node_runtime_aliases();
        let resolution = resolve_deeplink(&target, &cfg.profiles, &sources, &aliases);

        match &resolution {
            DeepLinkResolution::OpenDirect {
                profile_id,
                project,
                task,
                ..
            } => {
                {
                    let mut cfg_mut = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
                    if cfg_mut.profiles.iter().any(|p| p.id == *profile_id) {
                        cfg_mut.active_profile_id = Some(profile_id.clone());
                        let _ = save_config(&self.inner.config_dir, &cfg_mut);
                    }
                }
                {
                    let mut ui = self
                        .inner
                        .ui_state
                        .write()
                        .unwrap_or_else(|e| e.into_inner());
                    ui.navigation.active_view = ActiveView::TaskWorkspace;
                    ui.navigation.selected_profile_id = Some(profile_id.clone());
                    ui.navigation.selected_project_id = project.clone();
                    ui.navigation.selected_task_id = task.clone();
                    ui.navigation.selection_version += 1;
                    ui.pending_deeplink_notice = None;
                }
            }
            DeepLinkResolution::ReturnToOverview(notice) => {
                let mut ui = self
                    .inner
                    .ui_state
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                ui.navigation.active_view = ActiveView::WorkspaceHome;
                ui.pending_deeplink_notice = Some(notice.clone());
            }
        }

        self.inner.event_sink.emit(ClientEvent::DeepLinkNavigation {
            raw_url: raw_url.to_string(),
            target: Some(target),
            resolution: Some(resolution.clone()),
        });
        self.emit_window_command("focus");
        self.notify_ui_changed("deeplink_routed");
        Some(resolution)
    }

    pub fn take_deeplink_notice(&self) -> Option<DeeplinkNotice> {
        let notice = self
            .inner
            .ui_state
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .pending_deeplink_notice
            .take();
        if notice.is_some() {
            self.notify_ui_changed("deeplink_notice_cleared");
        }
        notice
    }

    pub fn handle_single_instance_activation(
        &self,
        activation: SingleInstanceActivation,
    ) -> Option<DeepLinkResolution> {
        self.emit_window_command("focus");
        for dl in &activation.deeplinks {
            if let Some(res) = self.route_deeplink(dl) {
                return Some(res);
            }
        }
        None
    }

    pub fn handle_tray_action(&self, action: TrayAction) {
        match action {
            TrayAction::TrayClick => {
                // TrayClick toggles the floating TrayPopoverWindow directly in `main.rs`
                // without pulling the main window forward.
            }
            TrayAction::ShowWindow => {
                self.emit_window_command("show");
            }
            TrayAction::HideWindow => {
                self.emit_window_command("hide");
            }
            TrayAction::ToggleWindow => {
                self.emit_window_command("toggle");
            }
            TrayAction::OpenWorkspaceHome => {
                self.return_to_workspace();
                self.emit_window_command("show");
            }
            TrayAction::OpenQuickBar => {
                self.set_quickbar_open(true);
            }
            TrayAction::NewTask => {
                self.open_new_task();
                self.emit_window_command("show");
            }
            TrayAction::OpenConnections => {
                self.open_settings(SettingsSection::Connections);
                self.emit_window_command("show");
            }
            TrayAction::SwitchProfile { profile_id } => {
                let changed = {
                    let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
                    if cfg.profiles.iter().any(|p| p.id == profile_id) {
                        cfg.active_profile_id = Some(profile_id.clone());
                        let _ = save_config(&self.inner.config_dir, &cfg);
                        true
                    } else {
                        false
                    }
                };
                if changed {
                    {
                        let mut ui = self
                            .inner
                            .ui_state
                            .write()
                            .unwrap_or_else(|e| e.into_inner());
                        let switched = ui.navigation.selected_profile_id.as_deref()
                            != Some(profile_id.as_str());
                        ui.navigation.selected_profile_id = Some(profile_id);
                        if switched {
                            ui.navigation.selected_project_id = None;
                            ui.navigation.selected_task_id = None;
                            ui.navigation.right_panel_open = false;
                        }
                        ui.navigation.active_view = ActiveView::TaskWorkspace;
                        ui.navigation.selection_version += 1;
                    }
                    self.notify_ui_changed("select_profile");
                }
                self.emit_window_command("show");
            }
            TrayAction::QuitApp => {
                self.emit_window_command("quit");
            }
        }
    }

    pub fn handle_hotkey_event(&self, _event: HotkeyEvent) {
        let was_open = self
            .inner
            .ui_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .navigation
            .quickbar_open;
        self.set_quickbar_open(!was_open);
    }

    #[must_use]
    pub fn list_editors(&self) -> EditorEnvironmentInfo {
        let cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        EditorEnvironmentInfo {
            editors: detect_installed_editors(),
            preferred_editor: cfg.preferred_editor.clone(),
            wsl_distros: detect_wsl_distros(),
            node_wsl_map: cfg.node_wsl_map.clone(),
        }
    }

    pub fn set_preferred_editor(&self, editor_id: Option<String>) -> Result<(), String> {
        let mut cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        cfg.preferred_editor = editor_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        save_config(&self.inner.config_dir, &cfg)?;
        self.notify_ui_changed("preferred_editor");
        Ok(())
    }

    pub fn open_in_editor(&self, req: &OpenInEditorRequest) -> Result<String, String> {
        let cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        launch_in_editor(req, cfg.preferred_editor.as_deref(), &cfg.node_wsl_map)
    }

    pub fn open_in_terminal(
        &self,
        path: &str,
        node_id: Option<&str>,
        wsl_distro: Option<&str>,
    ) -> Result<(), String> {
        let cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        launch_in_terminal(path, node_id, wsl_distro, &cfg.node_wsl_map)
    }

    pub fn reveal_in_file_manager(
        &self,
        path: &str,
        node_id: Option<&str>,
        wsl_distro: Option<&str>,
    ) -> Result<(), String> {
        let cfg = self.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        launch_in_file_manager(path, node_id, wsl_distro, &cfg.node_wsl_map)
    }
}

fn ensure_local_in_process_profile(cfg: &mut DesktopConfig, runtime_id: &str) -> String {
    if let Some(existing) = cfg.profiles.iter_mut().find(|p| {
        p.id == DEFAULT_LOCAL_HUB_ID
            || p.runtime_id
                .as_deref()
                .is_some_and(|r| r.eq_ignore_ascii_case(runtime_id))
            || is_local_host_profile_kind(&p.kind)
    }) {
        existing.runtime_id = Some(runtime_id.to_string());
        existing.include_in_workspace = true;
        if cfg.active_profile_id.is_none() {
            cfg.active_profile_id = Some(existing.id.clone());
        }
        return existing.id.clone();
    }

    if cfg.local_oob_dismissed && !cfg.profiles.is_empty() {
        return DEFAULT_LOCAL_HUB_ID.to_string();
    }

    let ts = now_ms_u64();
    let profile = HubProfile {
        id: DEFAULT_LOCAL_HUB_ID.to_string(),
        name: default_local_profile_name().to_string(),
        url: format!("http://127.0.0.1:{}", default_local_hub_port()),
        kind: default_local_profile_kind(),
        wsl_distro: None,
        ssh_target: None,
        ssh_remote_port: None,
        use_ssh_tunnel: false,
        runtime_id: Some(runtime_id.to_string()),
        include_in_workspace: true,
        wsl_keepalive_enabled: false,
        fallback_bridge_port: None,
        created_at: ts,
        updated_at: ts,
    };
    let id = profile.id.clone();
    cfg.profiles.insert(0, profile);
    if cfg.active_profile_id.is_none() {
        cfg.active_profile_id = Some(id.clone());
    }
    id
}

fn translate_hub_event_to_stream(event_type: &str, payload: &Value) -> Option<StreamEvent> {
    let at = payload
        .get("at")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_ms_i64);
    match event_type {
        "run.started" => {
            let run_obj = payload.get("run").unwrap_or(payload);
            let id = run_obj.get("id").and_then(Value::as_str)?.to_string();
            let run = LiveRunInfo {
                id,
                project_id: payload
                    .get("projectId")
                    .or_else(|| run_obj.get("projectId"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                task_id: payload
                    .get("taskId")
                    .or_else(|| run_obj.get("taskId"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                action: run_obj
                    .get("action")
                    .and_then(Value::as_str)
                    .unwrap_or("turn")
                    .to_string(),
                harness: run_obj
                    .get("harness")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string(),
                model: run_obj
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("default")
                    .to_string(),
                effective_model: run_obj
                    .get("effectiveModel")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                status: run_obj
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("running")
                    .to_string(),
                started_at: run_obj
                    .get("startedAt")
                    .and_then(Value::as_i64)
                    .unwrap_or(at),
                ended_at: run_obj.get("endedAt").and_then(Value::as_i64),
            };
            Some(StreamEvent::RunStarted { run, at })
        }
        "run.phase" => {
            let run_id = payload.get("runId").and_then(Value::as_str)?.to_string();
            let phase = match payload.get("phase").and_then(Value::as_str)? {
                "spawning" => RunExecutionPhase::Spawning,
                "initializing" => RunExecutionPhase::Initializing,
                "resuming_session" => RunExecutionPhase::ResumingSession,
                "awaiting_first_token" => RunExecutionPhase::AwaitingFirstToken,
                _ => return None,
            };
            let worker_mode = payload
                .get("workerMode")
                .and_then(|v| serde_json::from_value::<RunWorkerMode>(v.clone()).ok());
            Some(StreamEvent::RunPhase {
                run_id,
                phase,
                worker_mode,
                at,
            })
        }
        "run.delta" => {
            let run_id = payload.get("runId").and_then(Value::as_str)?.to_string();
            let kind = match payload
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("text")
            {
                "thinking" => DeltaKind::Thinking,
                _ => DeltaKind::Text,
            };
            let text = payload
                .get("text")
                .or_else(|| payload.get("delta"))
                .and_then(Value::as_str)?
                .to_string();
            Some(StreamEvent::RunDelta {
                run_id,
                kind,
                text,
                at,
            })
        }
        "run.log" => {
            let run_id = payload.get("runId").and_then(Value::as_str)?.to_string();
            let stream = payload
                .get("stream")
                .and_then(Value::as_str)
                .unwrap_or("stdout")
                .to_string();
            let text = payload
                .get("text")
                .or_else(|| payload.get("line"))
                .and_then(Value::as_str)?
                .to_string();
            Some(StreamEvent::RunLog {
                run_id,
                stream,
                text,
                at,
            })
        }
        "run.trace" => {
            let run_id = payload.get("runId").and_then(Value::as_str)?.to_string();
            let ev_val = payload.get("event").unwrap_or(payload);
            let event = serde_json::from_value::<RunTraceEvent>(ev_val.clone()).ok()?;
            Some(StreamEvent::RunTrace { run_id, event, at })
        }
        "run.ended" => {
            let run_obj = payload.get("run");
            let run_id = payload
                .get("runId")
                .or_else(|| run_obj.and_then(|r| r.get("id")))
                .and_then(Value::as_str)?
                .to_string();
            let status = run_obj
                .and_then(|r| r.get("status"))
                .or_else(|| payload.get("status"))
                .and_then(Value::as_str)
                .and_then(|s| match s {
                    "succeeded" | "completed" => Some(RunTerminalStatus::Succeeded),
                    "failed" => Some(RunTerminalStatus::Failed),
                    "cancelled" => Some(RunTerminalStatus::Cancelled),
                    _ => None,
                });
            Some(StreamEvent::RunEnded(RunEndedInput {
                run_id,
                at,
                project_id: payload
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                task_id: payload
                    .get("taskId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                action: run_obj
                    .and_then(|r| r.get("action"))
                    .or_else(|| payload.get("action"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                status,
                ephemeral: payload
                    .get("ephemeral")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            }))
        }
        "pipeline.phase" => {
            let task_id = payload.get("taskId").and_then(Value::as_str)?.to_string();
            let source_run_id = payload
                .get("sourceRunId")
                .and_then(Value::as_str)?
                .to_string();
            let phase = payload
                .get("phase")
                .and_then(Value::as_str)
                .and_then(|p| match p {
                    "wip" => Some(PipelinePhaseName::Wip),
                    "checks" => Some(PipelinePhaseName::Checks),
                    _ => None,
                });
            Some(StreamEvent::PipelinePhase(PipelinePhaseEvent {
                project_id: payload
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                task_id,
                source_run_id,
                phase,
                started_at: payload.get("startedAt").and_then(Value::as_i64),
                check_name: payload
                    .get("checkName")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                at,
            }))
        }
        "elicitation.pending" => {
            let item_val = payload.get("item").unwrap_or(payload);
            let item = serde_json::from_value::<PendingElicitationItem>(item_val.clone()).ok()?;
            Some(StreamEvent::ElicitationPending { item, at })
        }
        "elicitation.resolved" => {
            let elicitation_id = payload
                .get("elicitationId")
                .and_then(Value::as_str)?
                .to_string();
            Some(StreamEvent::ElicitationResolved { elicitation_id, at })
        }
        _ => None,
    }
}

fn extract_staged_attachment_ids(attachments: &[Value]) -> Vec<String> {
    attachments
        .iter()
        .filter_map(|item| {
            item.as_str()
                .or_else(|| item.get("id").and_then(Value::as_str))
                .or_else(|| item.get("stagedId").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        })
        .collect()
}

fn compose_turn_text_with_context(
    base_text: &str,
    plan_quotes: Option<&[PlanQuoteDraft]>,
    diff_comments: Option<&[DiffReviewComment]>,
    preview_contexts: Option<&[PreviewContextChip]>,
) -> String {
    let mut sections: Vec<String> = Vec::new();
    if let Some(quotes) = plan_quotes
        && !quotes.is_empty()
    {
        let mut buf = String::from("关于方案中的以下片段：\n");
        for q in quotes {
            let excerpt = q.text.trim();
            if excerpt.is_empty() {
                continue;
            }
            for line in excerpt.lines() {
                buf.push_str("> ");
                buf.push_str(line);
                buf.push('\n');
            }
        }
        sections.push(buf.trim_end().to_string());
    }
    if let Some(comments) = diff_comments
        && !comments.is_empty()
    {
        let mut buf = String::from("代码 Diff 审查批注：\n");
        for c in comments {
            let range = if c.line > 0 {
                format!(":L{}", c.line)
            } else {
                String::new()
            };
            buf.push_str(&format!("- `{}{range}`: {}\n", c.file_path, c.body.trim()));
        }
        sections.push(buf.trim_end().to_string());
    }
    if let Some(previews) = preview_contexts
        && !previews.is_empty()
    {
        let mut buf = String::from("实时预览上下文（来自内嵌 Dev Server 预览）：\n");
        for chip in previews {
            let kind_tag = match chip.kind {
                PreviewContextKind::Element => "页面元素",
                PreviewContextKind::ConsoleError => "运行报错",
                PreviewContextKind::ServerLog => "服务日志",
            };
            buf.push_str(&format!("### [{kind_tag}] {}\n", chip.label.trim()));
            if let Some(url) = chip.url.as_deref().filter(|s| !s.trim().is_empty()) {
                buf.push_str(&format!("- URL: `{}`\n", url.trim()));
            }
            let detail = chip.detail.trim();
            if !detail.is_empty() {
                buf.push_str(detail);
                buf.push('\n');
            }
        }
        sections.push(buf.trim_end().to_string());
    }
    let trimmed = base_text.trim();
    if !trimmed.is_empty() {
        sections.push(trimmed.to_string());
    }
    sections.join("\n\n")
}
