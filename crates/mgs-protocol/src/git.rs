//! Git observation, diff statistics, PR linkage, branch inventory, and delivery types.
//!
//! Mirrors `src/core/types/git.ts`.

use serde::{Deserialize, Serialize};

use crate::project::{GitRemoteProvider, ModelTarget};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineSnapshot {
    pub head: String,
    pub dirty: bool,
    pub fingerprint: String,
    pub captured_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    pub status: String,
    pub staged: bool,
    pub unstaged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub at: i64,
    pub subject: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffEvidenceStatus {
    Captured,
    Empty,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum DiffFilesScope {
    #[serde(rename = "baseline-relative")]
    BaselineRelative,
    #[serde(rename = "worktree")]
    Worktree,
    #[serde(rename = "none")]
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitObservation {
    pub is_git_repo: bool,
    pub head: String,
    #[serde(default)]
    pub fingerprint: Option<String>,
    pub dirty: bool,
    #[serde(default)]
    pub files: Vec<ChangedFile>,
    pub files_scope: DiffFilesScope,
    pub diff: String,
    pub diff_bytes: u64,
    pub diff_truncated: bool,
    pub diff_status: DiffEvidenceStatus,
    #[serde(default)]
    pub diff_reason: Option<String>,
    #[serde(default)]
    pub binary_files: Vec<String>,
    #[serde(default)]
    pub omitted_files: Vec<String>,
    #[serde(default)]
    pub baseline_requested: Option<String>,
    #[serde(default)]
    pub baseline_head: Option<String>,
    pub baseline_available: bool,
    #[serde(default)]
    pub commits: Vec<CommitInfo>,
    pub captured_at: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDiffStats {
    #[serde(default)]
    pub additions: u64,
    #[serde(default)]
    pub deletions: u64,
    #[serde(default)]
    pub files_changed: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrState {
    Open,
    Merged,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CiStatus {
    Pending,
    Success,
    Failure,
    Neutral,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePrLink {
    pub number: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<u64>,
    pub url: String,
    pub title: String,
    pub head_branch: String,
    pub base_branch: String,
    pub state: PrState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_ref_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_status: Option<CiStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_failed_names: Option<Vec<String>>,
    pub last_synced_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPrLink {
    pub provider: GitRemoteProvider,
    pub repo: String,
    pub number: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<u64>,
    pub url: String,
    pub title: String,
    pub head_branch: String,
    pub base_branch: String,
    pub state: PrState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_ref_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_status: Option<CiStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_failed_names: Option<Vec<String>>,
    pub last_synced_at: i64,
}

impl TaskPrLink {
    pub fn from_remote(provider: GitRemoteProvider, repo: String, remote: RemotePrLink) -> Self {
        Self {
            provider,
            repo,
            number: remote.number,
            provider_id: remote.provider_id,
            url: remote.url,
            title: remote.title,
            head_branch: remote.head_branch,
            base_branch: remote.base_branch,
            state: remote.state,
            merged_at: remote.merged_at,
            merge_commit: remote.merge_commit,
            head_ref_oid: remote.head_ref_oid,
            ci_status: remote.ci_status,
            ci_failed_names: remote.ci_failed_names,
            last_synced_at: remote.last_synced_at,
        }
    }
}

impl From<TaskPrLink> for RemotePrLink {
    fn from(pr: TaskPrLink) -> Self {
        Self {
            number: pr.number,
            provider_id: pr.provider_id,
            url: pr.url,
            title: pr.title,
            head_branch: pr.head_branch,
            base_branch: pr.base_branch,
            state: pr.state,
            merged_at: pr.merged_at,
            merge_commit: pr.merge_commit,
            head_ref_oid: pr.head_ref_oid,
            ci_status: pr.ci_status,
            ci_failed_names: pr.ci_failed_names,
            last_synced_at: pr.last_synced_at,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskDeliveryMode {
    LocalMerge,
    Pr,
    BranchCommit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDeliveryState {
    pub delivered_at: i64,
    pub mode: TaskDeliveryMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub short_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_count: Option<u64>,
    /// Deterministic content-tree hash captured at delivery time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_tree_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pushed_to_remote: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_remote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pushed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<TaskPrLink>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BranchSource {
    Local,
    Remote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BranchCheckedOutIn {
    Main,
    Worktree,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBranchItem {
    pub name: String,
    pub ref_name: String,
    pub source: BranchSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_name: Option<String>,
    /// True for remote branches that have no matching local `refs/heads/<name>` yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_only: Option<bool>,
    /// True for remote branches whose tip OID currently matches local `refs/heads/<name>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub same_as_local: Option<bool>,
    pub head: String,
    pub short_head: String,
    pub subject: String,
    pub committed_at: i64,
    pub is_current: bool,
    pub is_default: bool,
    #[serde(default)]
    pub upstream: Option<String>,
    pub ahead_remote: u64,
    pub behind_remote: u64,
    #[serde(default)]
    pub checked_out_in: Option<BranchCheckedOutIn>,
    #[serde(default)]
    pub checked_out_path: Option<String>,
    #[serde(default)]
    pub checked_out_task_id: Option<String>,
    #[serde(default)]
    pub checked_out_task_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBranchesResponse {
    pub is_git_repo: bool,
    #[serde(default)]
    pub current_branch: Option<String>,
    #[serde(default)]
    pub default_branch: Option<String>,
    pub main_dirty: bool,
    pub main_dirty_files_count: u64,
    pub has_origin_remote: bool,
    #[serde(default)]
    pub local: Vec<ProjectBranchItem>,
    #[serde(default)]
    pub remote: Vec<ProjectBranchItem>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverySuggestRequest {
    /// Explicit model chosen in the delivery dialog; omit to use the recent conversation model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ModelTarget>,
    /// Skip the fingerprint+model cache and force a fresh model call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliverySuggestSource {
    Model,
    Fallback,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverySuggestResponse {
    pub subject: String,
    pub body: String,
    pub pr_body: String,
    pub source: DeliverySuggestSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_target: Option<ModelTarget>,
    #[serde(default)]
    pub fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CascadeSyncStatus {
    Synced,
    UpToDate,
    Drifted,
    Conflict,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CascadeSyncItemResult {
    pub task_id: String,
    pub status: CascadeSyncStatus,
    pub behind_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
