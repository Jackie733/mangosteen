//! Transport-agnostic interactive card payloads, outbound message wrapper,
//! and card action results.
//!
//! Mirrors `src/hub/channels/cards.ts`.

use mgs_protocol::{
    GitRemoteProvider, HarnessId, ModelTarget, PendingElicitationItem, ReasoningEffort,
    ReviewVerdict, TaskBranchMode, TaskDerivedStatus, TaskInteractionMode,
};
use serde::{Deserialize, Serialize};

use crate::channels::router::ModelSlotScope;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksCardItem {
    pub index: usize,
    pub project_id: String,
    pub task_id: String,
    pub workspace_name: String,
    pub title: String,
    pub status: TaskDerivedStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<TaskInteractionMode>,
    pub is_running: bool,
    pub is_focus: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksCardPayload {
    pub items: Vec<TasksCardItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsCardItem {
    pub index: usize,
    pub id: String,
    pub name: String,
    pub is_general: bool,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsCardPayload {
    pub pending_project_id: Option<String>,
    pub items: Vec<ProjectsCardItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsCardItem {
    pub index: usize,
    pub harness: HarnessId,
    pub harness_label: String,
    pub model: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_locked: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsCardPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ModelSlotScope>,
    pub current: Option<ModelTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_current: Option<Option<ModelTarget>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_current: Option<Option<ModelTarget>>,
    pub items: Vec<ModelsCardItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    pub status: TaskDerivedStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<TaskInteractionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_general: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_plan: Option<bool>,
    pub is_running: bool,
    pub queued_count: usize,
    pub pending_elicitations: usize,
    pub is_focus: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_model_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationResolvedStatus {
    Accepted,
    Cancelled,
    Declined,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    pub item: PendingElicitationItem,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_status: Option<ElicitationResolvedStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    pub kind: String,
    pub alert_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    pub is_focus: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_general: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultCardImage {
    pub image_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResultCardStatus {
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResultCardAction {
    Turn,
    Plan,
    Review,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    pub status: ResultCardStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<ResultCardAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<TaskInteractionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_general: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_changes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_verdict: Option<ReviewVerdict>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_findings_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<ResultCardImage>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    pub mode: TaskInteractionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_general: Option<bool>,
    pub has_plan: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outline: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_chars: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliverCardPhase {
    #[default]
    Confirm,
    Submitting,
    Succeeded,
    PartialPushFailed,
    Failed,
    Cancelled,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliverCardMode {
    #[default]
    Merge,
    Commit,
    Pr,
}

impl DeliverCardMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Merge => "merge",
            Self::Commit => "commit",
            Self::Pr => "pr",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliverTargetCheckedOutIn {
    Main,
    OtherWorktree,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverCardExistingPr {
    pub number: u64,
    pub url: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    pub phase: DeliverCardPhase,
    pub mode: DeliverCardMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_mode: Option<TaskBranchMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_branch_checked_out_in: Option<DeliverTargetCheckedOutIn>,
    pub files_changed: u64,
    pub additions: u64,
    pub deletions: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behind_commits: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_dirty_files_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_worktree_dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_worktree_dirty_files_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_origin_remote: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_provider: Option<GitRemoteProvider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_summary: Option<String>,
    pub commit_message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_by_ai: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_pr: Option<DeliverCardExistingPr>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub natural_intent_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escape_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitting_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_push_after_merge: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_sync_pr: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_detected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_dirty_detected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgressCardKind {
    Run,
    Checks,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgressCardPhase {
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ProgressCardKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<TaskInteractionMode>,
    pub phase: ProgressCardPhase,
    pub stage_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_sec: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffCardFileItem {
    pub path: String,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    pub files_changed: u64,
    pub additions: u64,
    pub deletions: u64,
    pub files: Vec<DiffCardFileItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseConfirmCardPayload {
    pub project_id: String,
    pub workspace_name: String,
    pub task_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteCardProjectItem {
    pub index: usize,
    pub id: String,
    pub name: String,
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteCardPreviousItem {
    pub project_id: String,
    pub project_name: String,
    pub task_id: String,
    pub task_title: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromoteCardPhase {
    Select,
    Submitting,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteCardPayload {
    pub source_project_id: String,
    pub source_task_id: String,
    pub workspace_name: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    pub phase: PromoteCardPhase,
    pub close_source: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_close_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub carry_summary: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_promotions: Option<Vec<PromoteCardPreviousItem>>,
    pub projects: Vec<PromoteCardProjectItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_task_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_has_plan: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChannelCardPayload {
    Tasks(TasksCardPayload),
    Projects(ProjectsCardPayload),
    Models(ModelsCardPayload),
    Status(StatusCardPayload),
    Elicitation(ElicitationCardPayload),
    Attention(AttentionCardPayload),
    Result(ResultCardPayload),
    Plan(PlanCardPayload),
    Deliver(DeliverCardPayload),
    Progress(ProgressCardPayload),
    Diff(DiffCardPayload),
    CloseConfirm(CloseConfirmCardPayload),
    Promote(PromoteCardPayload),
}

impl ChannelCardPayload {
    pub const fn type_name(&self) -> &'static str {
        match self {
            Self::Tasks(_) => "tasks",
            Self::Projects(_) => "projects",
            Self::Models(_) => "models",
            Self::Status(_) => "status",
            Self::Elicitation(_) => "elicitation",
            Self::Attention(_) => "attention",
            Self::Result(_) => "result",
            Self::Plan(_) => "plan",
            Self::Deliver(_) => "deliver",
            Self::Progress(_) => "progress",
            Self::Diff(_) => "diff",
            Self::CloseConfirm(_) => "close_confirm",
            Self::Promote(_) => "promote",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelOutboundMessage {
    /// Plain-text representation used as fallback and by non-card transports.
    pub text: String,
    /// Optional rich interactive card payload for card-capable transports (e.g. Feishu).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<ChannelCardPayload>,
}

impl ChannelOutboundMessage {
    pub fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            card: None,
        }
    }

    pub fn with_card(text: impl Into<String>, card: ChannelCardPayload) -> Self {
        Self {
            text: text.into(),
            card: Some(card),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardToastType {
    Success,
    Info,
    Warning,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardToast {
    #[serde(rename = "type")]
    pub toast_type: CardToastType,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelCardActionResult {
    pub toast: CardToast,
    /// When present, replaces the card in place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<ChannelCardPayload>,
}

impl ChannelCardActionResult {
    pub fn toast(toast_type: CardToastType, content: impl Into<String>) -> Self {
        Self {
            toast: CardToast {
                toast_type,
                content: content.into(),
            },
            card: None,
        }
    }

    pub fn info(content: impl Into<String>) -> Self {
        Self::toast(CardToastType::Info, content)
    }

    pub fn success(content: impl Into<String>) -> Self {
        Self::toast(CardToastType::Success, content)
    }

    pub fn warning(content: impl Into<String>) -> Self {
        Self::toast(CardToastType::Warning, content)
    }

    pub fn error(content: impl Into<String>) -> Self {
        Self::toast(CardToastType::Error, content)
    }

    pub fn with_card(
        toast_type: CardToastType,
        content: impl Into<String>,
        card: ChannelCardPayload,
    ) -> Self {
        Self {
            toast: CardToast {
                toast_type,
                content: content.into(),
            },
            card: Some(card),
        }
    }
}
