//! Task state, messages, checkpoints, checks, queued turns, worktrees, index, and detail models.
//!
//! Mirrors `src/core/types/task.ts`.

use std::collections::BTreeMap;
use std::ops::Deref;

use serde::{Deserialize, Serialize};

use crate::git::{CiStatus, PrState, TaskDeliveryState, TaskDiffStats};
use crate::project::{GitRemoteProvider, ModelTarget};
use crate::review::{ReviewReport, ReviewVerdict};
use crate::runs::{AgentRunRecord, ElicitationField, ProviderSessionCursor, RunStatus};
use crate::shared::{AttachmentMeta, default_schema_version};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Open,
    Closed,
}

pub const TASK_STATUSES: &[TaskStatus] = &[TaskStatus::Open, TaskStatus::Closed];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskTitleSource {
    Default,
    Derived,
    Harness,
    User,
}

pub const TASK_TITLE_SOURCES: &[TaskTitleSource] = &[
    TaskTitleSource::Default,
    TaskTitleSource::Derived,
    TaskTitleSource::Harness,
    TaskTitleSource::User,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskInteractionMode {
    Auto,
    Plan,
}

pub const TASK_INTERACTION_MODES: &[TaskInteractionMode] =
    &[TaskInteractionMode::Auto, TaskInteractionMode::Plan];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskBranchMode {
    Spawn,
    Attach,
    MainDir,
}

pub const TASK_BRANCH_MODES: &[TaskBranchMode] = &[
    TaskBranchMode::Spawn,
    TaskBranchMode::Attach,
    TaskBranchMode::MainDir,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskWorktreeSetupStatus {
    Pending,
    Ok,
    Failed,
    Skipped,
}

pub const TASK_WORKTREE_SETUP_STATUSES: &[TaskWorktreeSetupStatus] = &[
    TaskWorktreeSetupStatus::Pending,
    TaskWorktreeSetupStatus::Ok,
    TaskWorktreeSetupStatus::Failed,
    TaskWorktreeSetupStatus::Skipped,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BranchRefSource {
    Local,
    Remote,
}

pub const BRANCH_REF_SOURCES: &[BranchRefSource] =
    &[BranchRefSource::Local, BranchRefSource::Remote];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskTier {
    Standard,
    Sota,
}

pub const TASK_TIERS: &[TaskTier] = &[TaskTier::Standard, TaskTier::Sota];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskDerivedStatus {
    NeedsAttention,
    Running,
    ChecksFailed,
    ReviewConcern,
    ReadyToDeliver,
    Idle,
    Closed,
}

impl TaskDerivedStatus {
    /// Inbox attention priority matching `ATTENTION_PRIORITY` in `src/core/inbox_triage.ts`
    /// and `TaskDerivedStatus.attentionPriority` in iOS `MangosteenProtocol`.
    pub const fn attention_priority(self) -> u8 {
        match self {
            Self::NeedsAttention => 0,
            Self::ChecksFailed => 1,
            Self::ReviewConcern => 2,
            Self::ReadyToDeliver => 3,
            Self::Running => 4,
            Self::Idle => 5,
            Self::Closed => 6,
        }
    }

    /// True when the task belongs in the attention inbox bucket (`attention_priority <= 3`).
    pub const fn requires_attention(self) -> bool {
        self.attention_priority() <= 3
    }
}

pub const TASK_DERIVED_STATUSES: &[TaskDerivedStatus] = &[
    TaskDerivedStatus::NeedsAttention,
    TaskDerivedStatus::Running,
    TaskDerivedStatus::ChecksFailed,
    TaskDerivedStatus::ReviewConcern,
    TaskDerivedStatus::ReadyToDeliver,
    TaskDerivedStatus::Idle,
    TaskDerivedStatus::Closed,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlashCommandKind {
    Plan,
    Review,
    Check,
    Compact,
    Ask,
}

pub const SLASH_COMMANDS: &[SlashCommandKind] = &[
    SlashCommandKind::Plan,
    SlashCommandKind::Review,
    SlashCommandKind::Check,
    SlashCommandKind::Compact,
    SlashCommandKind::Ask,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsultationRecommendation {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskConsultationReport {
    pub id: String,
    pub oracle_harness: String,
    pub oracle_model: String,
    pub question: String,
    pub summary: String,
    pub markdown: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommendations: Option<Vec<ConsultationRecommendation>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consulted_code_tree_hash: Option<String>,
    pub consulted_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskMessageRole {
    User,
    Assistant,
    Reviewer,
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskFileMention {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u64>,
}

pub const MAX_PASTE_BLOCKS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PasteBlockKind {
    Code,
    Text,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPasteBlock {
    pub start: usize,
    pub end: usize,
    pub line_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<PasteBlockKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPasteBlockHint {
    pub length: usize,
    pub prefix: String,
    pub sha256: String,
    pub line_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<PasteBlockKind>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMessageStepSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_ms: Option<u64>,
    pub read_files: u64,
    #[serde(default)]
    pub edited_files: Vec<String>,
    /// Total count of distinct files edited during this run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_files_count: Option<u64>,
    pub commands_run: u64,
    pub commands_failed: u64,
    pub total_tools: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TaskMessageBlock {
    Steps {
        summary: TaskMessageStepSummary,
    },
    Prose {
        text: String,
        /// True for brief pre-tool transitional commentary surfaced chronologically outside collapsible steps.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commentary: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Question {
        call_id: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answer_summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskRewindMode {
    ConversationAndCode,
    ConversationOnly,
    CodeOnly,
}

pub const TASK_REWIND_MODES: &[TaskRewindMode] = &[
    TaskRewindMode::ConversationAndCode,
    TaskRewindMode::ConversationOnly,
    TaskRewindMode::CodeOnly,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMessageCheckpoint {
    /// Git commit OID of exact working tree state before this turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_commit: Option<String>,
    /// Actual branch HEAD OID before this turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_head: Option<String>,
    /// Task's persisted `worktree.baseHead` at checkpoint time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_base_head: Option<String>,
    /// Git commit/tree OID of the staged index when staged contents differed from HEAD.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_tree: Option<String>,
    /// Pinned git ref name keeping snapshot objects reachable until GC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_name: Option<String>,
    /// Deterministic content-tree hash at checkpoint time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_tree_hash: Option<String>,
    /// SHA-256 of `plan.md` snapshot (`None` means `plan.md` did not exist).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_hash: Option<String>,
    pub captured_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRewindAffectedFile {
    pub path: String,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointKind {
    Exact,
    Inferred,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRewindPreview {
    pub message_id: String,
    pub message_text: String,
    pub messages_to_remove: u64,
    pub can_restore_code: bool,
    pub code_changes_detected: bool,
    pub plan_changes_detected: bool,
    #[serde(default)]
    pub affected_files: Vec<TaskRewindAffectedFile>,
    pub diff_stats: TaskDiffStats,
    pub has_delivery: bool,
    pub has_open_pr: bool,
    pub is_general: bool,
    pub checkpoint_kind: CheckpointKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRewindResult {
    pub backup_id: String,
    pub mode: TaskRewindMode,
    pub removed_messages: u64,
    pub restored_code: bool,
    pub restored_plan: bool,
    pub restored_message: TaskMessage,
    pub diff_stats: TaskDiffStats,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckOutcome {
    Passed,
    Failed,
    Skipped,
    TimedOut,
    Cancelled,
}

pub const CHECK_OUTCOMES: &[CheckOutcome] = &[
    CheckOutcome::Passed,
    CheckOutcome::Failed,
    CheckOutcome::Skipped,
    CheckOutcome::TimedOut,
    CheckOutcome::Cancelled,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCheckResult {
    pub id: String,
    pub check_id: String,
    pub name: String,
    pub command: String,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<CheckOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    /// True when the passing result was transparently reused from an identical command in a coding run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reused_from_run: Option<bool>,
    #[serde(default)]
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub output_preview: String,
    pub log_path: String,
    pub ran_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskChecksSnapshot {
    pub id: String,
    pub ran_at: i64,
    #[serde(default)]
    pub code_tree_hash: Option<String>,
    /// Base branch tip commit hash captured when checks executed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch_head: Option<String>,
    pub all_passed: bool,
    /// True when snapshot only covers a subset of applicable project checks passively claimed from a coding run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partial: Option<bool>,
    /// Total number of applicable (non-skipped) project checks when `partial` is true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applicable_count: Option<u64>,
    #[serde(default)]
    pub results: Vec<TaskCheckResult>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskDelegationKind {
    Research,
    Review,
}

/// Legacy M5 delegation archive record preserved for `schemaVersion: 7` on-disk compatibility.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMessageDelegation {
    pub kind: TaskDelegationKind,
    pub status: RunStatus,
    pub delegated_by_run_id: String,
    pub source_message_id: String,
    pub dispatch_seq: u64,
    pub commit: String,
    pub tree: String,
    pub baseline: String,
    pub tip: String,
    #[serde(default)]
    pub files: Vec<String>,
    pub objective: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_to_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_attempt_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_boot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_verification: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMessage {
    /// One durable entry per historical M5 restricted request (deprecated; kept for on-disk compatibility).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<TaskMessageDelegation>,
    pub id: String,
    pub role: TaskMessageRole,
    pub at: i64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<TaskInteractionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_fallback: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<AttachmentMeta>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<TaskFileMention>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paste_blocks: Option<Vec<TaskPasteBlock>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slash_command: Option<SlashCommandKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps_summary: Option<TaskMessageStepSummary>,
    /// Optional chronological semantic blocks persisted when a turn contains mid-turn prose or questions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocks: Option<Vec<TaskMessageBlock>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<TaskMessageCheckpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_report: Option<ReviewReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consultation: Option<TaskConsultationReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_snapshot: Option<TaskChecksSnapshot>,
    /// Persisted structured follow-up questions emitted by non-blocking turns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<ElicitationField>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTurn {
    pub id: String,
    pub created_at: i64,
    pub text: String,
    pub mode: TaskInteractionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<AttachmentMeta>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<TaskFileMention>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paste_blocks: Option<Vec<TaskPasteBlock>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_override: Option<ModelTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slash_command: Option<SlashCommandKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskWorktreeState {
    pub enabled: bool,
    /// Execution mode: spawn a `task/*` branch, attach an existing branch, or run in `main_dir`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_mode: Option<TaskBranchMode>,
    /// Whether the branch ref is owned and ephemeral to this task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_owned: Option<bool>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub base_branch: Option<String>,
    /// Exact baseline ref locked on task creation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub base_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_status: Option<TaskWorktreeSetupStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copied_files: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recycled_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCompactedFileSet {
    #[serde(default)]
    pub modified: Vec<String>,
    #[serde(default)]
    pub read: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPromotionRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    pub project_id: String,
    pub project_name: String,
    pub task_id: String,
    pub task_title: String,
    pub promoted_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskHandoffOriginMode {
    Base,
    CurrentBranch,
    CurrentState,
}

pub const TASK_HANDOFF_ORIGIN_MODES: &[TaskHandoffOriginMode] = &[
    TaskHandoffOriginMode::Base,
    TaskHandoffOriginMode::CurrentBranch,
    TaskHandoffOriginMode::CurrentState,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskHandoffOrigin {
    pub task_id: String,
    pub task_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub handed_off_at: i64,
    pub origin_mode: TaskHandoffOriginMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskHandoffTarget {
    pub task_id: String,
    pub task_title: String,
    pub handed_off_at: i64,
}

/// Persisted `.mangosteen/tasks/<id>/task.json` (`schemaVersion: 7`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskState {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub id: String,
    pub title: String,
    /// Origin of `title` so harness-native auto-titles never overwrite user edits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_source: Option<TaskTitleSource>,
    pub status: TaskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    pub revision: u64,
    pub mode: TaskInteractionMode,
    pub tier: TaskTier,
    pub worktree: TaskWorktreeState,
    #[serde(default)]
    pub messages: Vec<TaskMessage>,
    #[serde(default)]
    pub queued_turns: Vec<QueuedTurn>,
    #[serde(default)]
    pub runs: Vec<AgentRunRecord>,
    #[serde(default)]
    pub provider_sessions: BTreeMap<String, ProviderSessionCursor>,
    /// Persisted monotonic dispatch sequence for session cursor fencing across Hub restarts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_dispatch_seq: Option<u64>,
    #[serde(default)]
    pub latest_checks: Option<TaskChecksSnapshot>,
    #[serde(default)]
    pub latest_review: Option<ReviewReport>,
    #[serde(default)]
    pub delivery: Option<TaskDeliveryState>,
    #[serde(default)]
    pub attachments: Vec<AttachmentMeta>,
    /// Non-null when auto-heal exhausted or a run failed and needs human attention.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_reason: Option<String>,
    /// Compact summary generated by `/compact` to seed the next fresh session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compacted_summary: Option<String>,
    /// Message ID covered by the latest `/compact` (inclusive).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compacted_up_to_message_id: Option<String>,
    /// Modified/read file sets carried across successive `/compact` boundaries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compacted_files: Option<TaskCompactedFileSet>,
    /// Project tasks created by promoting this general conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promoted_to: Option<Vec<TaskPromotionRecord>>,
    /// Source task from which this task was handed off / forked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handed_off_from: Option<TaskHandoffOrigin>,
    /// Downstream tasks created by handing off from this task (capped at 50).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handed_off_to: Option<Vec<TaskHandoffTarget>>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPrSummary {
    pub provider: GitRemoteProvider,
    pub number: u64,
    pub url: String,
    pub state: PrState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_status: Option<CiStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskIndexEntry {
    pub id: String,
    pub title: String,
    pub status: TaskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<TaskInteractionMode>,
    pub tier: TaskTier,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_mode: Option<TaskBranchMode>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    pub has_plan: bool,
    pub message_count: u64,
    pub queued_count: u64,
    #[serde(default)]
    pub checks_all_passed: Option<bool>,
    #[serde(default)]
    pub review_verdict: Option<ReviewVerdict>,
    pub has_delivery: bool,
    /// Lightweight PR summary for sidebar display without reading `task.json`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<TaskPrSummary>,
    /// True when an open-PR task has local code changes after the latest PR delivery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_undelivered_changes: Option<bool>,
    /// Last observed worktree `codeTreeHash` cached on index.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_code_tree_hash: Option<String>,
    /// Last observed base branch head commit hash cached on index.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_base_branch_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_baseline_head: Option<String>,
    #[serde(default)]
    pub attention_reason: Option<String>,
    /// True when the open task's latest assistant message carries unanswered structured questions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_pending_questions: Option<bool>,
    #[serde(default)]
    pub diff_stats: TaskDiffStats,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<i64>,
}

/// Persisted `.mangosteen/tasks/index.json` (`schemaVersion: 7`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskIndexFile {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub tasks: Vec<TaskIndexEntry>,
}

/// Wire summary returned in task lists and hub state (`TaskIndexEntry` flattened with live signals).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSummary {
    #[serde(flatten)]
    pub entry: TaskIndexEntry,
    pub derived_status: TaskDerivedStatus,
    pub is_running: bool,
    pub waiting_elicitation_count: u64,
}

impl Deref for TaskSummary {
    type Target = TaskIndexEntry;

    fn deref(&self) -> &Self::Target {
        &self.entry
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDetail {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_target: Option<ModelTarget>,
    /// Transient UI hint for failed native-sandbox reviews.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_review_targets: Option<Vec<ModelTarget>>,
    pub state: TaskState,
    pub derived_status: TaskDerivedStatus,
    #[serde(default)]
    pub plan_markdown: Option<String>,
    pub diff_stats: TaskDiffStats,
    pub checks_stale: bool,
    pub review_stale: bool,
    /// True when latest checks ran against an older base branch tip than current base branch head.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_base_drifted: Option<bool>,
    /// True when latest review ran against an older base branch tip than current base branch head.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_base_drifted: Option<bool>,
    /// Number of commits the task worktree is behind its base branch tip.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behind_commits: Option<u64>,
    /// Current tip commit hash of the task's base branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_base_branch_head: Option<String>,
    #[serde(default)]
    pub current_code_tree_hash: Option<String>,
    pub is_running: bool,
    pub waiting_elicitation_count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillSource {
    Project,
    User,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredSkill {
    pub name: String,
    pub description: String,
    pub path: String,
    pub source: SkillSource,
}
