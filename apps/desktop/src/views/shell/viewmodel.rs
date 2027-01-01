//! Pure-Rust headless viewmodels for the desktop shell, multi-device sidebar,
//! OOB onboarding / WorkspaceHome, global search, Add/Edit Device dialogs,
//! Mobile Export dialog, QuickBar, Tray Popover, and RightInspector WebView visibility coordination.
//!
//! Compiles identically with and without the `gui` feature so all shell logic is
//! unit-testable headlessly under `--no-default-features`.

use std::collections::{HashMap, HashSet, VecDeque};

use mgs_client::events::{OobStateSnapshot, ProvisionLogEvent};
use mgs_client::profiles::HubProfileKind;
use mgs_client::registry::{
    ConnectionStatus, MobileExportStatus, WorkspaceElicitationItem, WorkspaceInboxTaskItem,
    WorkspaceProjectSummary, WorkspaceSnapshot, WorkspaceSourceSnapshot,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::state::{
    ActiveView, DesktopUiSnapshot, HubProfileView, SaveProfileInput, SearchResultItem, TaskFilter,
};
use crate::theme::DensityTokens;

/// Maximum buffered live provisioning log lines kept in `AddDeviceDialog`.
pub const MAX_PROVISION_LOG_LINES: usize = 500;

/// Sidebar presentation mode matching `DesktopSidebar.tsx`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SidebarMode {
    #[default]
    Projects,
    Timeline,
}

/// Semantic tone for sidebar badges, status dots, and titlebar connection pills.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum StatusTone {
    #[default]
    Neutral,
    Info,
    Success,
    Warning,
    Danger,
}

/// Single compact task row (`32px` height per `DensityTokens::MANGOSTEEN.task_row_height`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidebarTaskRow {
    pub profile_id: String,
    pub runtime_id: String,
    pub profile_name: String,
    pub project_id: String,
    pub project_name: String,
    pub is_general: bool,
    pub task_id: String,
    pub title: String,
    pub derived_status: String,
    pub status_label: String,
    pub tone: StatusTone,
    pub is_running: bool,
    pub needs_attention: bool,
    pub waiting_elicitation_count: u64,
    pub updated_at: u64,
    pub selected: bool,
    pub row_height_px: u32,
}

/// Project section nested under a Device group in `DesktopSidebar`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidebarProjectGroup {
    pub profile_id: String,
    pub project_id: String,
    pub name: String,
    pub root: String,
    pub is_general: bool,
    pub online: bool,
    pub stale: bool,
    pub collapsed: bool,
    pub open_count: u64,
    pub attention_count: u64,
    pub running_count: u64,
    pub selected: bool,
    pub tasks: Vec<SidebarTaskRow>,
}

/// Device (Hub profile) section in `DesktopSidebar`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidebarDeviceGroup {
    pub profile_id: String,
    pub runtime_id: Option<String>,
    pub name: String,
    pub kind: HubProfileKind,
    pub status: ConnectionStatus,
    pub status_label: String,
    pub status_tone: StatusTone,
    pub stale: bool,
    pub collapsed: bool,
    pub attention_count: usize,
    pub running_count: usize,
    pub projects: Vec<SidebarProjectGroup>,
}

/// Titlebar connection status summary pill across all joined devices.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionSummaryPill {
    pub online_count: usize,
    pub total_count: usize,
    pub label: String,
    pub tone: StatusTone,
}

/// Flattened fixed-height (`32px`) sidebar row consumed by GPUI `uniform_list` for O(visible)
/// 120Hz scrolling regardless of total task count.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FlatSidebarRow {
    DeviceHeader {
        profile_id: String,
        name: String,
        status_tone: StatusTone,
        collapsed: bool,
        attention_count: usize,
        is_local: bool,
    },
    ProjectHeader {
        profile_id: String,
        project_id: String,
        name: String,
        is_general: bool,
        selected: bool,
        collapsed: bool,
        open_count: u64,
    },
    Task(SidebarTaskRow),
}

/// Flattens a [`SidebarViewModel`] into uniform-height rows for virtualized `uniform_list`.
#[must_use]
pub fn flatten_sidebar_rows(vm: &SidebarViewModel, local_profile_id: &str) -> Vec<FlatSidebarRow> {
    match vm.mode {
        SidebarMode::Timeline => vm
            .timeline_tasks
            .iter()
            .cloned()
            .map(FlatSidebarRow::Task)
            .collect(),
        SidebarMode::Projects => {
            let multi_device = vm.devices.len() > 1;
            let mut rows = Vec::new();
            for dev in &vm.devices {
                if multi_device || dev.attention_count > 0 {
                    rows.push(FlatSidebarRow::DeviceHeader {
                        profile_id: dev.profile_id.clone(),
                        name: dev.name.clone(),
                        status_tone: dev.status_tone,
                        collapsed: dev.collapsed,
                        attention_count: dev.attention_count,
                        is_local: dev.profile_id == local_profile_id,
                    });
                }
                if dev.collapsed {
                    continue;
                }
                for proj in &dev.projects {
                    rows.push(FlatSidebarRow::ProjectHeader {
                        profile_id: proj.profile_id.clone(),
                        project_id: proj.project_id.clone(),
                        name: proj.name.clone(),
                        is_general: proj.project_id == mgs_protocol::project::GENERAL_WORKSPACE_ID,
                        selected: proj.selected,
                        collapsed: proj.collapsed,
                        open_count: proj.open_count,
                    });
                    if !proj.collapsed {
                        for task in &proj.tasks {
                            rows.push(FlatSidebarRow::Task(task.clone()));
                        }
                    }
                }
            }
            rows
        }
    }
}

/// Responsive panel layout disposition guaranteeing `CenterStage >= 420px` even on narrow
/// desktop viewports (`920–1199px`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShellPanelDisposition {
    pub show_inline_sidebar: bool,
    pub show_inline_right_panel: bool,
    pub show_overlay_right_panel: bool,
}

/// Computes whether Sidebar and RightInspector fit side-by-side or whether RightInspector must
/// degrade to a right-aligned overlay drawer to protect `CenterStage >= 420px`.
#[must_use]
pub fn resolve_narrow_panel_mode(
    window_width: f32,
    sidebar_open: bool,
    right_panel_open: bool,
) -> ShellPanelDisposition {
    let layout = crate::theme::LayoutMetrics::MANGOSTEEN;
    let is_narrow = window_width.is_finite() && window_width < layout.expanded_breakpoint;
    if !right_panel_open {
        return ShellPanelDisposition {
            show_inline_sidebar: sidebar_open,
            show_inline_right_panel: false,
            show_overlay_right_panel: false,
        };
    }
    if is_narrow && sidebar_open {
        // Protect CenterStage >= 420px: keep sidebar inline and float RightInspector as an overlay.
        ShellPanelDisposition {
            show_inline_sidebar: true,
            show_inline_right_panel: false,
            show_overlay_right_panel: true,
        }
    } else if window_width.is_finite()
        && window_width < (layout.center_stage_min_width + layout.right_panel_min_width)
    {
        ShellPanelDisposition {
            show_inline_sidebar: false,
            show_inline_right_panel: false,
            show_overlay_right_panel: true,
        }
    } else {
        ShellPanelDisposition {
            show_inline_sidebar: sidebar_open,
            show_inline_right_panel: true,
            show_overlay_right_panel: false,
        }
    }
}

/// Complete headless viewmodel for `DesktopSidebar`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidebarViewModel {
    pub mode: SidebarMode,
    pub task_filter: TaskFilter,
    pub filter_query: String,
    pub total_badge_count: u32,
    pub running_count: usize,
    pub connection_pill: ConnectionSummaryPill,
    pub devices: Vec<SidebarDeviceGroup>,
    pub timeline_tasks: Vec<SidebarTaskRow>,
    pub unjoined_profiles: Vec<HubProfileView>,
}

/// Maps a `ConnectionStatus` to a concise label and semantic tone.
#[must_use]
pub fn connection_status_meta(status: ConnectionStatus, stale: bool) -> (&'static str, StatusTone) {
    if stale {
        return ("已过期", StatusTone::Warning);
    }
    match status {
        ConnectionStatus::Online => ("在线", StatusTone::Success),
        ConnectionStatus::Connecting => ("连接中", StatusTone::Info),
        ConnectionStatus::Offline => ("离线", StatusTone::Danger),
        ConnectionStatus::AuthRequired => ("需要认证", StatusTone::Warning),
        ConnectionStatus::IdentityMismatch => ("身份不一致", StatusTone::Danger),
        ConnectionStatus::UpgradeRequired => ("需要升级", StatusTone::Warning),
        ConnectionStatus::Idle => ("未连接", StatusTone::Neutral),
    }
}

/// Maps a task `derived_status` + running/waiting/attention flags into label and semantic tone.
#[must_use]
pub fn task_status_meta(
    derived_status: &str,
    is_running: bool,
    waiting_elicitation_count: u64,
    attention_reason: Option<&str>,
) -> (&'static str, StatusTone, bool) {
    if waiting_elicitation_count > 0 {
        return ("待确认", StatusTone::Warning, true);
    }
    if is_running || derived_status == "running" {
        return ("运行中", StatusTone::Info, false);
    }
    match derived_status {
        "needs_attention" => ("待处理", StatusTone::Warning, true),
        "review_concern" => ("待审查", StatusTone::Warning, true),
        "checks_failed" => ("检查失败", StatusTone::Danger, true),
        "ready_to_deliver" => ("可交付", StatusTone::Success, false),
        "closed" => ("已关闭", StatusTone::Neutral, false),
        _ => {
            if attention_reason.is_some_and(|r| !r.trim().is_empty()) {
                ("待处理", StatusTone::Danger, true)
            } else {
                ("空闲", StatusTone::Neutral, false)
            }
        }
    }
}

/// Summarizes overall connection health across joined devices for the frameless `TitleBar`.
#[must_use]
pub fn compute_connection_pill(sources: &[WorkspaceSourceSnapshot]) -> ConnectionSummaryPill {
    let total = sources.len();
    if total == 0 {
        return ConnectionSummaryPill {
            online_count: 0,
            total_count: 0,
            label: "未连接设备".to_string(),
            tone: StatusTone::Warning,
        };
    }
    let online = sources
        .iter()
        .filter(|s| s.status == ConnectionStatus::Online && !s.stale)
        .count();
    let has_mismatch = sources
        .iter()
        .any(|s| s.status == ConnectionStatus::IdentityMismatch);
    let has_auth = sources
        .iter()
        .any(|s| s.status == ConnectionStatus::AuthRequired);

    let (label, tone) = if online == total {
        if total == 1 {
            (format!("{} · 在线", sources[0].name), StatusTone::Success)
        } else {
            (format!("{online}/{total} 设备在线"), StatusTone::Success)
        }
    } else if online == 0 {
        let lbl = if has_mismatch {
            "设备身份不一致".to_string()
        } else if has_auth {
            "需要访问密码".to_string()
        } else {
            format!("0/{total} 离线")
        };
        (lbl, StatusTone::Danger)
    } else {
        (format!("{online}/{total} 在线"), StatusTone::Warning)
    };

    ConnectionSummaryPill {
        online_count: online,
        total_count: total,
        label,
        tone,
    }
}

fn task_matches_filter(
    item: &WorkspaceInboxTaskItem,
    filter: TaskFilter,
    query_lower: &str,
) -> bool {
    let is_closed = item.derived_status == "closed"
        || item
            .task
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|s| s == "closed");
    match filter {
        TaskFilter::Open if is_closed => return false,
        TaskFilter::Closed if !is_closed => return false,
        _ => {}
    }

    if query_lower.is_empty() {
        return true;
    }
    item.title.to_ascii_lowercase().contains(query_lower)
        || item.project_name.to_ascii_lowercase().contains(query_lower)
        || item.profile_name.to_ascii_lowercase().contains(query_lower)
        || item.task_id.to_ascii_lowercase().contains(query_lower)
}

fn task_row_from_item(
    item: &WorkspaceInboxTaskItem,
    selected_profile: Option<&str>,
    selected_project: Option<&str>,
    selected_task: Option<&str>,
) -> SidebarTaskRow {
    let (status_label, tone, needs_attention) = task_status_meta(
        &item.derived_status,
        item.is_running,
        item.waiting_elicitation_count,
        item.attention_reason.as_deref(),
    );
    let selected = selected_task == Some(item.task_id.as_str())
        && selected_project.is_none_or(|p| p == item.project_id)
        && selected_profile.is_none_or(|p| p == item.profile_id);

    SidebarTaskRow {
        profile_id: item.profile_id.clone(),
        runtime_id: item.runtime_id.clone(),
        profile_name: item.profile_name.clone(),
        project_id: item.project_id.clone(),
        project_name: item.project_name.clone(),
        is_general: item.is_general,
        task_id: item.task_id.clone(),
        title: item.title.clone(),
        derived_status: item.derived_status.clone(),
        status_label: status_label.to_string(),
        tone,
        is_running: item.is_running || item.derived_status == "running",
        needs_attention,
        waiting_elicitation_count: item.waiting_elicitation_count,
        updated_at: item.updated_at,
        selected,
        row_height_px: DensityTokens::MANGOSTEEN.task_row_height as u32,
    }
}

fn sort_sidebar_rows(rows: &mut [SidebarTaskRow]) {
    rows.sort_by(|a, b| {
        b.needs_attention
            .cmp(&a.needs_attention)
            .then_with(|| b.is_running.cmp(&a.is_running))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.title.cmp(&b.title))
    });
}

/// Builds the complete Device -> Project -> Tasks hierarchy AND flat Timeline list for `DesktopSidebar`.
#[must_use]
pub fn build_sidebar_model(
    snapshot: &DesktopUiSnapshot,
    filter_query: &str,
    mode: SidebarMode,
    collapsed_devices: &HashSet<String>,
    collapsed_projects: &HashSet<(String, String)>,
) -> SidebarViewModel {
    let query_lower = filter_query.trim().to_ascii_lowercase();
    let nav = &snapshot.navigation;
    let selected_profile = nav.selected_profile_id.as_deref();
    let selected_project = nav.selected_project_id.as_deref();
    let selected_task = nav.selected_task_id.as_deref();

    let mut devices = Vec::with_capacity(snapshot.workspace.sources.len());
    let mut timeline_tasks = Vec::new();
    let mut seen_timeline = HashSet::new();

    for source in &snapshot.workspace.sources {
        let mut tasks_by_project: HashMap<&str, Vec<SidebarTaskRow>> = HashMap::new();
        for task in &source.tasks {
            if !task_matches_filter(task, nav.task_filter, &query_lower) {
                continue;
            }
            let row = task_row_from_item(task, selected_profile, selected_project, selected_task);
            let tl_key = (
                row.runtime_id.clone(),
                row.project_id.clone(),
                row.task_id.clone(),
            );
            if seen_timeline.insert(tl_key) {
                timeline_tasks.push(row.clone());
            }
            tasks_by_project
                .entry(task.project_id.as_str())
                .or_default()
                .push(row);
        }

        let mut projects = Vec::with_capacity(source.projects.len());
        for proj in &source.projects {
            let mut proj_tasks = tasks_by_project
                .remove(proj.id.as_str())
                .unwrap_or_default();
            sort_sidebar_rows(&mut proj_tasks);

            if !query_lower.is_empty()
                && proj_tasks.is_empty()
                && !proj.name.to_ascii_lowercase().contains(&query_lower)
                && !source.name.to_ascii_lowercase().contains(&query_lower)
            {
                continue;
            }

            let proj_selected = nav.active_view == ActiveView::TaskWorkspace
                && selected_profile == Some(source.profile_id.as_str())
                && selected_project == Some(proj.id.as_str())
                && selected_task.is_none();

            projects.push(SidebarProjectGroup {
                profile_id: source.profile_id.clone(),
                project_id: proj.id.clone(),
                name: if proj.is_general {
                    "通用对话".to_string()
                } else {
                    proj.name.clone()
                },
                root: proj.root.clone(),
                is_general: proj.is_general,
                online: proj.online,
                stale: proj.stale,
                collapsed: collapsed_projects
                    .contains(&(source.profile_id.clone(), proj.id.clone())),
                open_count: proj.open_count,
                attention_count: proj.attention_count,
                running_count: proj.running_count,
                selected: proj_selected,
                tasks: proj_tasks,
            });
        }

        // Order general workspace first, then by attention/running count and name.
        projects.sort_by(|a, b| {
            b.is_general
                .cmp(&a.is_general)
                .then_with(|| b.attention_count.cmp(&a.attention_count))
                .then_with(|| b.running_count.cmp(&a.running_count))
                .then_with(|| a.name.cmp(&b.name))
        });

        let (status_label, status_tone) = connection_status_meta(source.status, source.stale);
        devices.push(SidebarDeviceGroup {
            profile_id: source.profile_id.clone(),
            runtime_id: source.runtime_id.clone(),
            name: source.name.clone(),
            kind: source.kind.clone(),
            status: source.status,
            status_label: status_label.to_string(),
            status_tone,
            stale: source.stale,
            collapsed: collapsed_devices.contains(&source.profile_id),
            attention_count: source.inbox.attention_count,
            running_count: source.inbox.running_count,
            projects,
        });
    }

    sort_sidebar_rows(&mut timeline_tasks);

    let unjoined_profiles = snapshot
        .profiles
        .iter()
        .filter(|p| !p.include_in_workspace)
        .cloned()
        .collect();

    SidebarViewModel {
        mode,
        task_filter: nav.task_filter,
        filter_query: filter_query.to_string(),
        total_badge_count: snapshot.badge_count,
        running_count: snapshot.workspace.running_count,
        connection_pill: compute_connection_pill(&snapshot.workspace.sources),
        devices,
        timeline_tasks,
        unjoined_profiles,
    }
}

// =============================================================================
// OOB Onboarding & WorkspaceHome State Machine
// =============================================================================

/// Typed OOB local bootstrap phase derived from `OobStateSnapshot`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum OobPhase {
    #[default]
    Idle,
    Bootstrapping,
    Ready,
    Error,
}

impl OobPhase {
    #[must_use]
    pub fn from_snapshot(snap: &OobStateSnapshot) -> Self {
        match snap.state.as_str() {
            "bootstrapping" => Self::Bootstrapping,
            "ready" => Self::Ready,
            "error" => Self::Error,
            _ => Self::Idle,
        }
    }
}

/// Pure-Rust OOB onboarding flow state machine.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OobFlowState {
    pub phase: OobPhase,
    pub message: Option<String>,
    pub attempts: u32,
    pub dismissed_welcome: bool,
}

impl OobFlowState {
    #[must_use]
    pub fn from_snapshot(snap: &OobStateSnapshot) -> Self {
        Self {
            phase: OobPhase::from_snapshot(snap),
            message: snap.message.clone(),
            attempts: 0,
            dismissed_welcome: false,
        }
    }

    pub fn sync_from_snapshot(&mut self, snap: &OobStateSnapshot) {
        self.phase = OobPhase::from_snapshot(snap);
        self.message = snap.message.clone();
    }

    pub fn start_bootstrap(&mut self) {
        self.phase = OobPhase::Bootstrapping;
        self.attempts = self.attempts.saturating_add(1);
        self.message = Some("正在初始化本机内嵌 Mangosteen 服务…".to_string());
    }

    pub fn mark_ready(&mut self) {
        self.phase = OobPhase::Ready;
        self.message = None;
    }

    pub fn mark_error(&mut self, err: impl Into<String>) {
        self.phase = OobPhase::Error;
        self.message = Some(err.into());
    }

    pub fn dismiss_welcome(&mut self) {
        self.dismissed_welcome = true;
    }

    /// Returns `true` when onboarding UI should be emphasized on `WorkspaceHome`.
    #[must_use]
    pub fn should_show_onboarding(&self, snapshot: &DesktopUiSnapshot) -> bool {
        if self.phase != OobPhase::Ready {
            return true;
        }
        if self.dismissed_welcome {
            return false;
        }
        let has_non_general_project = snapshot
            .workspace
            .sources
            .iter()
            .flat_map(|s| s.projects.iter())
            .any(|p| !p.is_general);
        let has_any_task = !snapshot.workspace.tasks.is_empty();
        !has_non_general_project && !has_any_task
    }
}

/// Center-stage screen selected by `MangosteenDesktopApp`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CenterStageRoute {
    WorkspaceHome,
    TaskWorkspace,
    Settings,
    Automations,
}

/// Resolves which center-stage view should render for the current navigation state.
#[must_use]
pub fn resolve_center_stage(snapshot: &DesktopUiSnapshot) -> CenterStageRoute {
    match snapshot.navigation.active_view {
        ActiveView::WorkspaceHome => CenterStageRoute::WorkspaceHome,
        ActiveView::Settings => CenterStageRoute::Settings,
        ActiveView::Automations => CenterStageRoute::Automations,
        ActiveView::TaskWorkspace => {
            if snapshot.navigation.selected_task_id.is_some()
                || snapshot.navigation.selected_project_id.is_some()
            {
                CenterStageRoute::TaskWorkspace
            } else {
                CenterStageRoute::WorkspaceHome
            }
        }
    }
}

// =============================================================================
// Shell Modal Overlay & RightInspectorPanel WebView Visibility Coordination
// =============================================================================

/// Active top-level modal overlay rendered above the main shell.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ShellModalKind {
    #[default]
    None,
    GlobalSearch,
    AddDevice,
    EditDevice {
        profile_id: String,
    },
    MobileExport {
        profile_id: String,
    },
    ShortcutCheatSheet,
}

impl ShellModalKind {
    #[must_use]
    pub fn is_open(&self) -> bool {
        !matches!(self, Self::None)
    }
}

/// Coordinates modal overlays and guarantees that `RightInspectorPanel::set_panel_visible(false)`
/// is invoked whenever the panel is collapsed, the user navigates away from `TaskWorkspace`,
/// no task is active, OR ANY overlay modal (`GlobalSearch`, `AddDevice`, `EditDevice`, `MobileExport`)
/// is opened — preventing native OS WebViews (`SandboxPreview`) from floating above dialogs!
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ShellLayoutCoordinator {
    pub active_modal: ShellModalKind,
    last_reported_right_panel_visible: Option<bool>,
}

impl ShellLayoutCoordinator {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn open_modal(&mut self, modal: ShellModalKind) {
        self.active_modal = modal;
    }

    pub fn close_modal(&mut self) {
        self.active_modal = ShellModalKind::None;
    }

    /// Computes whether the right inspector panel (and any native WebView inside it)
    /// may be visible on screen right now.
    #[must_use]
    pub fn effective_right_panel_visible(&self, snapshot: &DesktopUiSnapshot) -> bool {
        if self.active_modal.is_open() {
            return false;
        }
        if snapshot.navigation.search_dialog_open {
            return false;
        }
        if snapshot.navigation.active_view != ActiveView::TaskWorkspace {
            return false;
        }
        if snapshot.navigation.selected_task_id.is_none() {
            return false;
        }
        snapshot.navigation.right_panel_open
    }

    /// Returns `Some(new_visible)` only when visibility transitioned (or on first sync),
    /// telling the GPUI shell to call `right_panel.set_panel_visible(new_visible, cx)`.
    pub fn next_right_panel_visibility_transition(
        &mut self,
        snapshot: &DesktopUiSnapshot,
    ) -> Option<bool> {
        self.next_right_panel_visibility_transition_with_overlay(snapshot, false)
    }

    /// Overlay-aware variant that also hides the native WebView whenever a child modal,
    /// notification toast, or QuickBar overlay is visible above the right inspector panel.
    pub fn next_right_panel_visibility_transition_with_overlay(
        &mut self,
        snapshot: &DesktopUiSnapshot,
        extra_overlay_active: bool,
    ) -> Option<bool> {
        let next = self.effective_right_panel_visible(snapshot)
            && !extra_overlay_active
            && !snapshot.navigation.quickbar_open;
        if self.last_reported_right_panel_visible == Some(next) {
            None
        } else {
            self.last_reported_right_panel_visible = Some(next);
            Some(next)
        }
    }
}

// =============================================================================
// Global Search (`Cmd/Ctrl+K`) ViewModel
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GlobalQuickAction {
    NewTask,
    OpenWorkspaceHome,
    OpenAddDevice,
    OpenAutomations,
    OpenSettings,
    OpenShortcuts,
    ToggleTheme,
    ToggleSidebar,
}

impl GlobalQuickAction {
    pub const ALL: &'static [Self] = &[
        Self::NewTask,
        Self::OpenAddDevice,
        Self::OpenAutomations,
        Self::OpenSettings,
        Self::OpenShortcuts,
        Self::ToggleTheme,
        Self::ToggleSidebar,
    ];

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::NewTask => "新建任务",
            Self::OpenWorkspaceHome => "返回工作空间总览",
            Self::OpenAddDevice => "连接新设备 (Local / WSL / SSH / HTTP)",
            Self::OpenAutomations => "打开定时任务 / Automations",
            Self::OpenSettings => "打开全局设置",
            Self::OpenShortcuts => "快捷键速查 (⌘⇧/ / Ctrl+Shift+/)",
            Self::ToggleTheme => "切换明暗主题",
            Self::ToggleSidebar => "折叠 / 展开侧边栏",
        }
    }

    #[must_use]
    pub const fn keywords(self) -> &'static str {
        match self {
            Self::NewTask => "new task 新建 任务",
            Self::OpenWorkspaceHome => "home overview 总览 首页",
            Self::OpenAddDevice => "add device wsl ssh hub 添加 连接 设备",
            Self::OpenAutomations => "automation schedule cron gitee 定时 自动化",
            Self::OpenSettings => "settings config mcp feishu models 设置 配置",
            Self::OpenShortcuts => "shortcuts keys help cheat sheet 快捷键 帮助 速查",
            Self::ToggleTheme => "theme dark light plum 主题 暗黑 浅色",
            Self::ToggleSidebar => "sidebar toggle 侧边栏",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GlobalSearchEntry {
    Result(Box<SearchResultItem>),
    Action(GlobalQuickAction),
}

#[derive(Debug, Clone, Default)]
pub struct GlobalSearchState {
    pub query: String,
    pub entries: Vec<GlobalSearchEntry>,
    pub selected_index: usize,
}

impl GlobalSearchState {
    #[must_use]
    pub fn shortcut_hint(is_macos: bool) -> &'static str {
        if is_macos { "⌘K" } else { "Ctrl+K" }
    }

    pub fn update_query(&mut self, query: impl Into<String>, hits: Vec<SearchResultItem>) {
        self.query = query.into();
        let q = self.query.trim().to_ascii_lowercase();
        let mut entries: Vec<GlobalSearchEntry> = hits
            .into_iter()
            .map(|item| GlobalSearchEntry::Result(Box::new(item)))
            .collect();

        for &action in GlobalQuickAction::ALL {
            if q.is_empty()
                || action.label().to_ascii_lowercase().contains(&q)
                || action.keywords().to_ascii_lowercase().contains(&q)
            {
                entries.push(GlobalSearchEntry::Action(action));
            }
        }
        self.entries = entries;
        if self.selected_index >= self.entries.len() {
            self.selected_index = 0;
        }
    }

    pub fn move_down(&mut self) {
        if !self.entries.is_empty() {
            self.selected_index = (self.selected_index + 1) % self.entries.len();
        }
    }

    pub fn move_up(&mut self) {
        if !self.entries.is_empty() {
            self.selected_index = if self.selected_index == 0 {
                self.entries.len() - 1
            } else {
                self.selected_index - 1
            };
        }
    }

    #[must_use]
    pub fn selected(&self) -> Option<&GlobalSearchEntry> {
        self.entries.get(self.selected_index)
    }
}

// =============================================================================
// AddDeviceDialog ViewModel (Local / WSL / SSH / Direct HTTP + Live ProvisionLog)
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AddDeviceTab {
    #[default]
    Local,
    Wsl,
    Ssh,
    Manual,
}

impl AddDeviceTab {
    pub const ALL: &'static [Self] = &[Self::Local, Self::Wsl, Self::Ssh, Self::Manual];

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Local => "本机服务",
            Self::Wsl => "WSL2",
            Self::Ssh => "SSH 远端",
            Self::Manual => "直连 HTTP",
        }
    }
}

/// Bounded streaming buffer for `ClientEvent::ProvisionLog` lines rendered inside `AddDeviceDialog`.
#[derive(Debug, Clone, Default)]
pub struct ProvisionLogBuffer {
    pub lines: VecDeque<ProvisionLogEvent>,
    pub running: bool,
    pub status_message: Option<String>,
    pub is_error: bool,
}

impl ProvisionLogBuffer {
    pub fn start(&mut self, title: impl Into<String>) {
        self.lines.clear();
        self.running = true;
        self.is_error = false;
        self.status_message = Some(title.into());
    }

    pub fn push(&mut self, event: ProvisionLogEvent) {
        if self.lines.len() >= MAX_PROVISION_LOG_LINES {
            self.lines.pop_front();
        }
        self.lines.push_back(event);
    }

    pub fn finish_ok(&mut self, summary: impl Into<String>) {
        self.running = false;
        self.is_error = false;
        self.status_message = Some(summary.into());
    }

    pub fn finish_err(&mut self, err: impl Into<String>) {
        self.running = false;
        self.is_error = true;
        self.status_message = Some(err.into());
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddDeviceFormState {
    pub tab: AddDeviceTab,
    pub local_port: String,
    pub local_join: bool,
    pub wsl_distro: String,
    pub wsl_port: String,
    pub wsl_allow_download: bool,
    pub wsl_join: bool,
    pub ssh_target: String,
    pub ssh_name: String,
    pub ssh_remote_port: String,
    pub ssh_use_tunnel: bool,
    pub ssh_join: bool,
    pub manual_name: String,
    pub manual_url: String,
    pub manual_password: String,
    pub manual_join: bool,
}

impl Default for AddDeviceFormState {
    fn default() -> Self {
        Self {
            tab: AddDeviceTab::Local,
            local_port: "4318".to_string(),
            local_join: true,
            wsl_distro: String::new(),
            wsl_port: "4318".to_string(),
            wsl_allow_download: true,
            wsl_join: true,
            ssh_target: String::new(),
            ssh_name: String::new(),
            ssh_remote_port: "4318".to_string(),
            ssh_use_tunnel: true,
            ssh_join: true,
            manual_name: String::new(),
            manual_url: String::new(),
            manual_password: String::new(),
            manual_join: true,
        }
    }
}

/// Validated submission intent produced by [`validate_add_device_form`].
#[derive(Debug, Clone)]
pub enum ValidatedAddDeviceAction {
    ProvisionLocal {
        port: u16,
        join_workspace: bool,
    },
    ProvisionWsl {
        distro: String,
        port: u16,
        allow_download: bool,
        join_workspace: bool,
    },
    ProvisionSsh {
        ssh_target: String,
        name: Option<String>,
        remote_port: u16,
        use_tunnel: bool,
        join_workspace: bool,
    },
    SaveManual(SaveProfileInput),
}

/// Parses a TCP port string strictly within `1..=65535`.
pub fn parse_valid_port(raw: &str, field_label: &str) -> Result<u16, String> {
    let trimmed = raw.trim();
    let port: u16 = trimmed
        .parse()
        .map_err(|_| format!("{field_label}必须是 1-65535 之间的有效端口号"))?;
    if port == 0 {
        return Err(format!("{field_label}必须大于 0"));
    }
    Ok(port)
}

/// Validates an HTTP/HTTPS Hub endpoint URL.
pub fn validate_http_url(raw: &str, field_label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("请填写{field_label}"));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| format!("{field_label}格式无效，请以 http:// 或 https:// 开头"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("{field_label}仅支持 http:// 或 https:// 协议"));
    }
    if parsed.host_str().is_none() {
        return Err(format!("{field_label}缺少有效主机名"));
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

/// Validates the active tab of [`AddDeviceFormState`].
pub fn validate_add_device_form(
    form: &AddDeviceFormState,
) -> Result<ValidatedAddDeviceAction, String> {
    match form.tab {
        AddDeviceTab::Local => {
            let port = parse_valid_port(&form.local_port, "本机端口")?;
            Ok(ValidatedAddDeviceAction::ProvisionLocal {
                port,
                join_workspace: form.local_join,
            })
        }
        AddDeviceTab::Wsl => {
            let distro = form.wsl_distro.trim().to_string();
            if distro.is_empty() {
                return Err("请先选择或填写 WSL2 发行版名称".to_string());
            }
            if distro
                .chars()
                .any(|c| c.is_control() || c == '/' || c == '\\')
            {
                return Err("WSL2 发行版名称包含非法字符".to_string());
            }
            let port = parse_valid_port(&form.wsl_port, "WSL 服务端口")?;
            Ok(ValidatedAddDeviceAction::ProvisionWsl {
                distro,
                port,
                allow_download: form.wsl_allow_download,
                join_workspace: form.wsl_join,
            })
        }
        AddDeviceTab::Ssh => {
            let target = form.ssh_target.trim().to_string();
            if target.is_empty() {
                return Err("请填写 SSH 目标主机（例如 ubuntu-dev 或 user@host）".to_string());
            }
            if target.chars().any(char::is_whitespace) {
                return Err("SSH 目标主机不能包含空白字符".to_string());
            }
            let remote_port = parse_valid_port(&form.ssh_remote_port, "远端端口")?;
            let name = {
                let n = form.ssh_name.trim();
                if n.is_empty() {
                    None
                } else {
                    Some(n.to_string())
                }
            };
            Ok(ValidatedAddDeviceAction::ProvisionSsh {
                ssh_target: target,
                name,
                remote_port,
                use_tunnel: form.ssh_use_tunnel,
                join_workspace: form.ssh_join,
            })
        }
        AddDeviceTab::Manual => {
            let name = form.manual_name.trim().to_string();
            if name.is_empty() {
                return Err("请填写设备显示名称".to_string());
            }
            let url = validate_http_url(&form.manual_url, "服务地址")?;
            let password = {
                let p = form.manual_password.trim();
                if p.is_empty() {
                    None
                } else {
                    Some(p.to_string())
                }
            };
            Ok(ValidatedAddDeviceAction::SaveManual(SaveProfileInput {
                id: None,
                name,
                url,
                password,
                clear_password: None,
                activate: Some(false),
                kind: Some(HubProfileKind::ManualUrl),
                wsl_distro: None,
                ssh_target: None,
                ssh_remote_port: None,
                use_ssh_tunnel: Some(false),
                include_in_workspace: Some(form.manual_join),
            }))
        }
    }
}

// =============================================================================
// EditDeviceDialog ViewModel
// =============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditDeviceFormState {
    pub profile_id: String,
    pub original_url: String,
    pub had_password: bool,
    pub name: String,
    pub url: String,
    pub password: String,
    pub clear_password: bool,
    pub include_in_workspace: bool,
}

impl EditDeviceFormState {
    #[must_use]
    pub fn from_profile(profile: &HubProfileView) -> Self {
        Self {
            profile_id: profile.id.clone(),
            original_url: profile.url.clone(),
            had_password: profile.has_password,
            name: profile.name.clone(),
            url: profile.url.clone(),
            password: String::new(),
            clear_password: false,
            include_in_workspace: profile.include_in_workspace,
        }
    }

    #[must_use]
    pub fn url_changed(&self) -> bool {
        self.url.trim().trim_end_matches('/') != self.original_url.trim().trim_end_matches('/')
    }

    pub fn validate(&self) -> Result<SaveProfileInput, String> {
        let name = self.name.trim().to_string();
        if name.is_empty() {
            return Err("设备名称不能为空".to_string());
        }
        let url = validate_http_url(&self.url, "服务地址")?;
        let new_password = {
            let p = self.password.trim();
            if p.is_empty() {
                None
            } else {
                Some(p.to_string())
            }
        };
        // Security parity with EditDeviceDialog.tsx: if URL changed and no new password provided,
        // never silently reuse the old host's keychain password.
        let clear_password =
            if self.clear_password || (self.url_changed() && new_password.is_none()) {
                Some(true)
            } else {
                None
            };
        Ok(SaveProfileInput {
            id: Some(self.profile_id.clone()),
            name,
            url,
            password: new_password,
            clear_password,
            activate: None,
            kind: None,
            wsl_distro: None,
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: None,
            include_in_workspace: Some(self.include_in_workspace),
        })
    }
}

// =============================================================================
// MobileExportDialog ViewModel (Pairing URI + SAS Approval + Paired Devices + Outbound Relay)
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum MobileExportTab {
    #[default]
    Pairing,
    OutboundRelay,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairedMobileDevice {
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub paired_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingSasApproval {
    pub session_id: String,
    pub device_name: String,
    pub sas_code: String,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MobilePairingState {
    pub pairing_uri: Option<String>,
    pub invite_expires_at: Option<String>,
    pub invite_label: String,
    pub pending_sas: Vec<PendingSasApproval>,
    pub paired_devices: Vec<PairedMobileDevice>,
    pub relay_url: Option<String>,
    pub bark_url: String,
}

/// Parses `/api/hub/mobile/status` JSON payload into [`MobilePairingState`].
#[must_use]
pub fn parse_mobile_status_json(val: &Value) -> MobilePairingState {
    let pairing_uri = val
        .get("pairingUri")
        .or_else(|| val.get("inviteUri"))
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let invite_expires_at = val
        .get("expiresAt")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let relay_url = val
        .get("relayUrl")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let bark_url = val
        .get("barkUrl")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let paired_devices = val
        .get("devices")
        .or_else(|| val.get("pairedDevices"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let device_id = item
                        .get("id")
                        .or_else(|| item.get("deviceId"))
                        .and_then(Value::as_str)?
                        .to_string();
                    let name = item
                        .get("name")
                        .or_else(|| item.get("label"))
                        .and_then(Value::as_str)
                        .unwrap_or("iOS 设备")
                        .to_string();
                    let platform = item
                        .get("platform")
                        .and_then(Value::as_str)
                        .unwrap_or("iOS")
                        .to_string();
                    Some(PairedMobileDevice {
                        device_id,
                        name,
                        platform,
                        paired_at: item
                            .get("pairedAt")
                            .or_else(|| item.get("createdAt"))
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        last_seen_at: item
                            .get("lastSeenAt")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        online: item.get("online").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let pending_sas = val
        .get("pendingApprovals")
        .or_else(|| val.get("pendingSas"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let session_id = item
                        .get("sessionId")
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)?
                        .to_string();
                    let sas_code = item
                        .get("sasCode")
                        .or_else(|| item.get("sas"))
                        .and_then(Value::as_str)?
                        .to_string();
                    let device_name = item
                        .get("deviceName")
                        .or_else(|| item.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("待配对 iOS 设备")
                        .to_string();
                    Some(PendingSasApproval {
                        session_id,
                        device_name,
                        sas_code,
                        expires_at: item
                            .get("expiresAt")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    MobilePairingState {
        pairing_uri,
        invite_expires_at,
        invite_label: String::new(),
        pending_sas,
        paired_devices,
        relay_url,
        bark_url,
    }
}

/// Checks if a Hub URL uses plaintext `http://` on a non-loopback host.
#[must_use]
pub fn is_insecure_plaintext_lan_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    !matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OutboundRelayFormState {
    pub profile_id: String,
    pub already_configured: bool,
    pub use_ssh_forward: bool,
    pub ssh_target: String,
    pub ssh_remote_host: String,
    pub ssh_remote_port: String,
    pub ssh_local_port: String,
    pub hub_url: String,
    pub node_id: String,
    /// Never prefilled from stored secret; cleared immediately on close/submit.
    pub token: String,
    pub allow_insecure_lan: bool,
}

impl OutboundRelayFormState {
    #[must_use]
    pub fn from_status(profile_id: &str, status: &MobileExportStatus) -> Self {
        Self {
            profile_id: profile_id.to_string(),
            already_configured: status.enabled
                || status.node_id.as_deref().is_some_and(|s| !s.is_empty()),
            use_ssh_forward: false,
            ssh_target: String::new(),
            ssh_remote_host: "127.0.0.1".to_string(),
            ssh_remote_port: "4318".to_string(),
            ssh_local_port: "14318".to_string(),
            hub_url: status.hub_url.clone().unwrap_or_default(),
            node_id: status.node_id.clone().unwrap_or_default(),
            token: String::new(),
            allow_insecure_lan: false,
        }
    }

    pub fn clear_sensitive(&mut self) {
        self.token.clear();
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.use_ssh_forward {
            if self.ssh_target.trim().is_empty() {
                return Err("已开启 SSH 加密转发，请填写 SSH 目标主机".to_string());
            }
            let _ = parse_valid_port(&self.ssh_remote_port, "远端端口")?;
            let _ = parse_valid_port(&self.ssh_local_port, "本地端口")?;
        } else {
            let url = validate_http_url(&self.hub_url, "手机入口 Hub 地址")?;
            if is_insecure_plaintext_lan_url(&url) && !self.allow_insecure_lan {
                return Err("检测到非回环明文地址，请勾选风险确认项或改用 SSH 加密转发".to_string());
            }
        }
        let has_token = !self.token.trim().is_empty();
        let has_node_id = !self.node_id.trim().is_empty();
        if has_token && !has_node_id {
            return Err("填写节点令牌时必须同时填写节点 ID".to_string());
        }
        if !self.already_configured && (!has_token || !has_node_id) {
            return Err("首次配置共享入口需要填写节点 ID 与节点令牌".to_string());
        }
        Ok(())
    }
}

// =============================================================================
// QuickBar (`Cmd/Ctrl+Shift+M`) Cross-Device Composer & Task Switcher ViewModel
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum QuickBarMode {
    #[default]
    Dispatch,
    SwitchTask,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum QuickDispatchRunMode {
    #[default]
    Auto,
    Plan,
}

impl QuickDispatchRunMode {
    #[must_use]
    pub const fn as_api_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Plan => "plan",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickBarProjectOption {
    pub key: String,
    pub profile_id: String,
    pub profile_name: String,
    pub project_id: String,
    pub project_name: String,
    pub is_general: bool,
    pub online: bool,
    pub stale: bool,
}

impl QuickBarProjectOption {
    #[must_use]
    pub fn make_key(profile_id: &str, project_id: &str) -> String {
        format!("{profile_id}::{project_id}")
    }

    #[must_use]
    pub fn is_dispatchable(&self) -> bool {
        self.online && !self.stale
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickBarDispatchPayload {
    pub profile_id: String,
    pub project_id: String,
    pub prompt: String,
    pub mode: QuickDispatchRunMode,
}

/// Pure-Rust viewmodel for `QuickBarWindow`.
///
/// Safety invariant (matching `QuickBarApp.tsx`): `selected_project_key` NEVER silently
/// auto-selects the first or last-used project — the user must explicitly choose a target
/// device + project before dispatching a task.
#[derive(Debug, Clone, Default)]
pub struct QuickBarViewModel {
    pub mode: QuickBarMode,
    pub dispatch_mode: QuickDispatchRunMode,
    pub projects: Vec<QuickBarProjectOption>,
    pub selected_project_key: Option<String>,
    pub prompt: String,
    pub task_query: String,
    pub filtered_tasks: Vec<SidebarTaskRow>,
    pub selected_task_index: usize,
    pub online_source_count: usize,
    pub total_source_count: usize,
    pub status_banner: Option<(String, StatusTone)>,
}

/// Resolves the single preferred online device for unified general conversation entry:
/// 1) explicit `default_general_profile_id` if online and not stale
/// 2) online local host profile
/// 3) first online workspace source
#[must_use]
pub fn resolve_general_chat_target_profile_id(snapshot: &DesktopUiSnapshot) -> Option<String> {
    if let Some(ref pref) = snapshot.default_general_profile_id
        && snapshot
            .workspace
            .sources
            .iter()
            .filter(|s| s.status == ConnectionStatus::Online && !s.stale)
            .any(|s| &s.profile_id == pref)
    {
        return Some(pref.clone());
    }
    if let Some(local) = snapshot
        .workspace
        .sources
        .iter()
        .filter(|s| s.status == ConnectionStatus::Online && !s.stale)
        .find(|s| s.profile_id == snapshot.local_profile_id)
    {
        return Some(local.profile_id.clone());
    }
    snapshot
        .workspace
        .sources
        .iter()
        .find(|s| s.status == ConnectionStatus::Online && !s.stale)
        .map(|s| s.profile_id.clone())
}

impl QuickBarViewModel {
    pub fn sync_from_snapshot(&mut self, snapshot: &DesktopUiSnapshot) {
        self.total_source_count = snapshot.workspace.sources.len();
        self.online_source_count = snapshot
            .workspace
            .sources
            .iter()
            .filter(|s| s.status == ConnectionStatus::Online && !s.stale)
            .count();

        let preferred_general_pid = resolve_general_chat_target_profile_id(snapshot);
        let mut emitted_general = false;
        let mut options = Vec::new();
        for source in &snapshot.workspace.sources {
            let source_online = source.status == ConnectionStatus::Online && !source.stale;
            for proj in &source.projects {
                if proj.is_general {
                    let is_preferred = preferred_general_pid
                        .as_deref()
                        .is_some_and(|pid| pid == source.profile_id);
                    if !is_preferred || emitted_general {
                        continue;
                    }
                    emitted_general = true;
                }
                options.push(QuickBarProjectOption {
                    key: QuickBarProjectOption::make_key(&source.profile_id, &proj.id),
                    profile_id: source.profile_id.clone(),
                    profile_name: source.name.clone(),
                    project_id: proj.id.clone(),
                    project_name: if proj.is_general {
                        "通用对话".to_string()
                    } else {
                        proj.name.clone()
                    },
                    is_general: proj.is_general,
                    online: source_online && proj.online,
                    stale: source.stale || proj.stale,
                });
            }
        }
        // Fallback if preferred general source had no general workspace entry yet
        if !emitted_general {
            for source in &snapshot.workspace.sources {
                let source_online = source.status == ConnectionStatus::Online && !source.stale;
                if let Some(proj) = source.projects.iter().find(|p| p.is_general) {
                    options.insert(
                        0,
                        QuickBarProjectOption {
                            key: QuickBarProjectOption::make_key(&source.profile_id, &proj.id),
                            profile_id: source.profile_id.clone(),
                            profile_name: source.name.clone(),
                            project_id: proj.id.clone(),
                            project_name: "通用对话".to_string(),
                            is_general: true,
                            online: source_online && proj.online,
                            stale: source.stale || proj.stale,
                        },
                    );
                    break;
                }
            }
        }
        self.projects = options;

        // If previously chosen project went offline/stale, clear it explicitly (never silently fall back).
        if let Some(ref key) = self.selected_project_key {
            let still_ok = self
                .projects
                .iter()
                .find(|p| &p.key == key)
                .is_some_and(QuickBarProjectOption::is_dispatchable);
            if !still_ok {
                self.selected_project_key = None;
                self.status_banner = Some((
                    "之前选择的目标设备或项目当前不可用，请重新明确选择目标项目。".to_string(),
                    StatusTone::Warning,
                ));
            }
        }

        self.rebuild_task_filter(snapshot);
    }

    pub fn set_task_query(&mut self, query: impl Into<String>, snapshot: &DesktopUiSnapshot) {
        self.task_query = query.into();
        self.rebuild_task_filter(snapshot);
    }

    fn rebuild_task_filter(&mut self, snapshot: &DesktopUiSnapshot) {
        let q = self.task_query.trim().to_ascii_lowercase();
        let mut rows: Vec<SidebarTaskRow> = snapshot
            .workspace
            .tasks
            .iter()
            .filter(|t| task_matches_filter(t, TaskFilter::Open, &q))
            .map(|t| task_row_from_item(t, None, None, None))
            .collect();
        sort_sidebar_rows(&mut rows);
        rows.truncate(24);
        self.filtered_tasks = rows;
        if self.selected_task_index >= self.filtered_tasks.len() {
            self.selected_task_index = 0;
        }
    }

    pub fn select_project(&mut self, key: impl Into<String>) -> Result<(), String> {
        let key = key.into();
        let Some(opt) = self.projects.iter().find(|p| p.key == key) else {
            return Err("未找到目标项目".to_string());
        };
        if !opt.is_dispatchable() {
            return Err("该设备或项目当前离线/已过期，禁止派发写入".to_string());
        }
        self.selected_project_key = Some(key);
        self.status_banner = None;
        Ok(())
    }

    pub fn validate_dispatch(&self) -> Result<QuickBarDispatchPayload, String> {
        let Some(ref key) = self.selected_project_key else {
            return Err("请先明确选择目标设备和项目（不会自动写入最近使用的项目）。".to_string());
        };
        let Some(opt) = self.projects.iter().find(|p| &p.key == key) else {
            return Err("所选目标项目已不存在，请重新选择。".to_string());
        };
        if !opt.is_dispatchable() {
            return Err("所选目标设备当前离线，无法派发新任务。".to_string());
        }
        let prompt = self.prompt.trim().to_string();
        if prompt.is_empty() {
            return Err("请输入任务内容或指令。".to_string());
        }
        Ok(QuickBarDispatchPayload {
            profile_id: opt.profile_id.clone(),
            project_id: opt.project_id.clone(),
            prompt,
            mode: self.dispatch_mode,
        })
    }

    pub fn move_task_down(&mut self) {
        if !self.filtered_tasks.is_empty() {
            self.selected_task_index = (self.selected_task_index + 1) % self.filtered_tasks.len();
        }
    }

    pub fn move_task_up(&mut self) {
        if !self.filtered_tasks.is_empty() {
            self.selected_task_index = if self.selected_task_index == 0 {
                self.filtered_tasks.len() - 1
            } else {
                self.selected_task_index - 1
            };
        }
    }
}

// =============================================================================
// TrayPopoverWindow ViewModel
// =============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayDeviceStatusRow {
    pub profile_id: String,
    pub name: String,
    pub status_label: String,
    pub tone: StatusTone,
    pub attention_count: usize,
    pub running_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayAttentionItem {
    pub profile_id: String,
    pub project_id: String,
    pub task_id: String,
    pub title: String,
    pub subtitle: String,
    pub badge_label: String,
    pub tone: StatusTone,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TrayPopoverViewModel {
    pub badge_count: u32,
    pub running_count: usize,
    pub connection_pill: ConnectionSummaryPill,
    pub pending_elicitations: Vec<WorkspaceElicitationItem>,
    pub attention_items: Vec<TrayAttentionItem>,
    pub running_items: Vec<TrayAttentionItem>,
    pub devices: Vec<TrayDeviceStatusRow>,
}

/// Builds the compact `TrayPopoverWindow` inbox + device status viewmodel.
#[must_use]
pub fn build_tray_popover_model(snapshot: &DesktopUiSnapshot) -> TrayPopoverViewModel {
    let ws: &WorkspaceSnapshot = &snapshot.workspace;
    let devices = ws
        .sources
        .iter()
        .map(|s| {
            let (lbl, tone) = connection_status_meta(s.status, s.stale);
            TrayDeviceStatusRow {
                profile_id: s.profile_id.clone(),
                name: s.name.clone(),
                status_label: lbl.to_string(),
                tone,
                attention_count: s.inbox.attention_count,
                running_count: s.inbox.running_count,
            }
        })
        .collect();

    let attention_items = ws
        .attention
        .iter()
        .take(12)
        .map(|item| {
            let (lbl, tone, _) = task_status_meta(
                &item.derived_status,
                item.is_running,
                item.waiting_elicitation_count,
                item.attention_reason.as_deref(),
            );
            TrayAttentionItem {
                profile_id: item.profile_id.clone(),
                project_id: item.project_id.clone(),
                task_id: item.task_id.clone(),
                title: item.title.clone(),
                subtitle: format!("{} · {}", item.profile_name, item.project_name),
                badge_label: lbl.to_string(),
                tone,
            }
        })
        .collect();

    let running_items = ws
        .running
        .iter()
        .take(8)
        .map(|item| TrayAttentionItem {
            profile_id: item.profile_id.clone(),
            project_id: item.project_id.clone(),
            task_id: item.task_id.clone(),
            title: item.title.clone(),
            subtitle: format!("{} · {}", item.profile_name, item.project_name),
            badge_label: "运行中".to_string(),
            tone: StatusTone::Info,
        })
        .collect();

    TrayPopoverViewModel {
        badge_count: snapshot.badge_count,
        running_count: ws.running_count,
        connection_pill: compute_connection_pill(&ws.sources),
        pending_elicitations: ws.elicitations.iter().take(6).cloned().collect(),
        attention_items,
        running_items,
        devices,
    }
}

/// Helper summarizing a single `WorkspaceProjectSummary` for cards.
#[must_use]
pub fn format_project_counters(proj: &WorkspaceProjectSummary) -> String {
    let mut parts = Vec::new();
    if proj.attention_count > 0 {
        parts.push(format!("{} 待处理", proj.attention_count));
    }
    if proj.running_count > 0 {
        parts.push(format!("{} 运行中", proj.running_count));
    }
    if parts.is_empty() {
        format!("{} 进行中", proj.open_count)
    } else {
        parts.join(" · ")
    }
}
