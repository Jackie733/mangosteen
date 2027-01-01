//! Typed UI state, navigation enums, composer drafts, inline diff comments, search results,
//! and command inputs/outputs for [`super::DesktopAppController`].

use serde::{Deserialize, Serialize};
use serde_json::Value;

use mgs_client::deeplink::DeeplinkNotice;
use mgs_client::events::OobStateSnapshot;
use mgs_client::profiles::HubProfileKind;
use mgs_client::registry::{ConnectionStatus, WorkspaceSnapshot};

use crate::theme::{LayoutMetrics, MangosteenThemeMode, MotionPreference};

/// Top-level application view in the GPUI desktop shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ActiveView {
    #[default]
    WorkspaceHome,
    TaskWorkspace,
    Settings,
    Automations,
}

/// Right-hand inspector panel tabs in `TaskWorkspace`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RightPanelTab {
    #[default]
    Diff,
    Terminal,
    SandboxPreview,
    Context,
    Checks,
}

/// Settings canvas section selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SettingsSection {
    #[default]
    General,
    Connections,
    Notifications,
    Channels,
    Models,
    Mcp,
    Nodes,
    MobileExport,
    About,
}

/// Task list status filter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TaskFilter {
    #[default]
    Open,
    Closed,
}

/// Complete navigation & shell chrome state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationState {
    pub active_view: ActiveView,
    pub settings_section: SettingsSection,
    pub selected_profile_id: Option<String>,
    pub selected_project_id: Option<String>,
    pub selected_task_id: Option<String>,
    pub right_panel_open: bool,
    pub right_panel_tab: RightPanelTab,
    pub right_panel_width: f32,
    pub sidebar_open: bool,
    pub sidebar_width: f32,
    pub task_filter: TaskFilter,
    pub search_dialog_open: bool,
    pub quickbar_open: bool,
    pub selection_version: u64,
}

impl Default for NavigationState {
    fn default() -> Self {
        Self {
            active_view: ActiveView::WorkspaceHome,
            settings_section: SettingsSection::General,
            selected_profile_id: None,
            selected_project_id: None,
            selected_task_id: None,
            right_panel_open: false,
            right_panel_tab: RightPanelTab::Diff,
            right_panel_width: 480.0,
            sidebar_open: true,
            sidebar_width: LayoutMetrics::MANGOSTEEN.sidebar_default_width,
            task_filter: TaskFilter::Open,
            search_dialog_open: false,
            quickbar_open: false,
            selection_version: 0,
        }
    }
}

/// Quoted excerpt from `plan.md` attached to a composer draft.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanQuoteDraft {
    pub id: String,
    pub text: String,
}

/// Active sub-mode inside `RightPanelTab::SandboxPreview`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PreviewSubMode {
    /// Live Dev Server running in the task's Git worktree (`PreviewManager`).
    #[default]
    LiveApp,
    /// Static HTML / Mermaid artifact generated in conversation (`SandboxPreviewView`).
    Artifact,
}

/// Source category for structured live-preview context chips attached to Composer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreviewContextKind {
    /// Visual Element Picker selection (DOM selector + text + bounds + key computed styles).
    Element,
    /// Captured browser console error / uncaught exception / failed network request.
    ConsoleError,
    /// Dev Server stdout/stderr failure log excerpt.
    ServerLog,
}

/// Removable context chip captured from Live Preview and injected into the next Composer turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewContextChip {
    pub id: String,
    pub kind: PreviewContextKind,
    /// Short chip label shown in Composer (e.g. `button.cta-primary` or `TypeError: ...`).
    pub label: String,
    /// Structured markdown block prepended to the outgoing agent prompt.
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub created_at: i64,
}

/// Live Dev Server preview status snapshot for a task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TaskPreviewStatusSummary {
    /// `"idle" | "starting" | "running" | "failed" | "stopped"`
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Reachable URL resolved for the desktop client (local or remote host).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default)]
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_tail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub idle_timeout_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_loopback_warning: Option<String>,
}

/// Inline code-review comment attached to a specific file/line in a task's diff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffReviewComment {
    pub id: String,
    pub file_path: String,
    pub line: u32,
    /// `"new"` or `"old"`
    pub side: String,
    pub body: String,
    pub created_at: i64,
}

/// Persisted per-task composer draft stored in SQLite (`local_drafts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerDraft {
    pub text: String,
    pub use_worktree: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_target: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_name: Option<String>,
    #[serde(default)]
    pub attachments: Vec<Value>,
    #[serde(default)]
    pub mentions: Vec<Value>,
    #[serde(default)]
    pub plan_quotes: Vec<PlanQuoteDraft>,
    #[serde(default)]
    pub diff_comments: Vec<DiffReviewComment>,
}

impl Default for ComposerDraft {
    fn default() -> Self {
        Self {
            text: String::new(),
            use_worktree: true,
            branch: None,
            model_target: None,
            skill_name: None,
            attachments: Vec::new(),
            mentions: Vec::new(),
            plan_quotes: Vec::new(),
            diff_comments: Vec::new(),
        }
    }
}

impl ComposerDraft {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.text.trim().is_empty()
            && self.skill_name.is_none()
            && self.attachments.is_empty()
            && self.mentions.is_empty()
            && self.plan_quotes.is_empty()
            && self.diff_comments.is_empty()
    }
}

/// Remembered model selection per `(runtime_id, project_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastModelChoice {
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// Remembered branch / worktree selection per `(runtime_id, project_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastBranchChoice {
    pub branch_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_name: Option<String>,
    pub use_worktree: bool,
}

/// UI presentation view for a configured Hub/Device profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubProfileView {
    pub id: String,
    pub name: String,
    pub url: String,
    pub kind: HubProfileKind,
    pub is_in_process_local: bool,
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
    pub connection_status: ConnectionStatus,
    pub last_seen_at: Option<u64>,
    pub last_error: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// Global search hit (`⌘K`) spanning devices, projects, and tasks across all joined sources.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultItem {
    /// `"device" | "project" | "task"`
    pub kind: String,
    pub profile_id: String,
    pub runtime_id: Option<String>,
    pub profile_name: String,
    pub project_id: Option<String>,
    pub task_id: Option<String>,
    pub title: String,
    pub subtitle: String,
    pub status: Option<String>,
    pub score: u32,
}

/// Notification describing why subscribers should re-render.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DesktopUiChange {
    StateUpdated {
        revision: u64,
        reason: String,
    },
    StreamBatch {
        revision: u64,
        dirty_runs: Vec<String>,
        dirty_tasks: Vec<String>,
        events_ingested: usize,
    },
    WindowCommand {
        action: String,
    },
}

/// Immutable UI snapshot read by GPUI views on every render frame.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUiSnapshot {
    pub revision: u64,
    pub navigation: NavigationState,
    pub theme_mode: MangosteenThemeMode,
    pub motion_preference: MotionPreference,
    pub oob_state: OobStateSnapshot,
    pub active_profile_id: Option<String>,
    pub default_general_profile_id: Option<String>,
    pub local_profile_id: String,
    pub local_runtime_id: String,
    pub profiles: Vec<HubProfileView>,
    pub workspace: WorkspaceSnapshot,
    pub badge_count: u32,
    pub pending_deeplink_notice: Option<DeeplinkNotice>,
    pub last_stream_flush_ms: i64,
}

/// Input for adding or editing a Hub/device connection profile.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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

/// Input for creating a new task on the selected profile & project.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskRequest {
    pub title: Option<String>,
    pub prompt: Option<String>,
    pub use_worktree: Option<bool>,
    pub branch_mode: Option<String>,
    pub base_branch: Option<String>,
    pub branch: Option<String>,
    pub mode: Option<String>,
    pub target: Option<Value>,
    pub skill_name: Option<String>,
    pub attachments: Option<Vec<Value>>,
    pub mentions: Option<Vec<Value>>,
    pub paste_block_hints: Option<Vec<Value>>,
}

/// Input for sending, steering, or queueing a conversation turn.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnRequest {
    pub text: String,
    pub mode: Option<String>,
    /// `"default" | "steer" | "queue"`
    pub dispatch_mode: Option<String>,
    pub target: Option<Value>,
    pub skill_name: Option<String>,
    pub attachments: Option<Vec<Value>>,
    pub mentions: Option<Vec<Value>>,
    pub paste_block_hints: Option<Vec<Value>>,
    pub plan_quotes: Option<Vec<PlanQuoteDraft>>,
    pub diff_comments: Option<Vec<DiffReviewComment>>,
}

/// Input for `/ask` cross-model read-only consultation (`POST /api/tasks/:id/consult`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsultTaskRequest {
    pub question: String,
    pub target: Option<Value>,
    pub attachments: Option<Vec<Value>>,
    pub mentions: Option<Vec<Value>>,
}

/// Input for answering a pending elicitation / approval prompt.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerElicitationRequest {
    pub profile_id: Option<String>,
    pub run_id: String,
    pub elicitation_id: String,
    pub action: String,
    pub content: Option<Value>,
}

/// Input for executing a task rewind (`code_and_conversation`, `conversation_only`, `code_only`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindExecuteRequest {
    pub message_id: String,
    pub mode: String,
}

/// Input for updating task metadata (title, pinned, mode, target).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskMetaRequest {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub mode: Option<String>,
    pub target: Option<Value>,
}
