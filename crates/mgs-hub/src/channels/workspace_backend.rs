//! Clean async workspace backend trait decoupling channel routing/controller from
//! `HubExecutor` and `NodeTunnelServer`.
//!
//! Mirrors `src/hub/channels/workspace_backend.ts` without importing `crate::executor`
//! or `crate::nodes`, so `mgs-server` and desktop runtimes can bind both local and
//! remote multi-node execution seamlessly.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use mgs_core::attachments::StageUploadInput;
use mgs_core::engine::{TaskDiffResponse, TaskPromotionCloseSkippedReason};
use mgs_protocol::{
    AttachmentMeta, CascadeSyncItemResult, DeliverySuggestResponse, DiscoveredSkill,
    ElicitationResponsePayload, HarnessId, MangosteenError, MangosteenErrorCode, MangosteenResult,
    ModelTarget, PendingElicitationItem, ReasoningEffort, TaskDeliveryState, TaskInteractionMode,
    TaskPrLink, TaskState, TaskSummary,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::model_visibility::{get_visible_models_for_harness, is_harness_disabled};
use crate::types::{HarnessInfo, HubModelVisibilityConfig};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Subscription guard returned by `ChannelWorkspaceBackend::subscribe`.
/// Dropping or calling `unsubscribe()` detaches the listener.
pub struct ChannelEventUnsubscribe {
    cleanup: Option<Box<dyn FnOnce() + Send + Sync>>,
}

impl ChannelEventUnsubscribe {
    pub fn noop() -> Self {
        Self { cleanup: None }
    }

    pub fn new(cleanup: impl FnOnce() + Send + Sync + 'static) -> Self {
        Self {
            cleanup: Some(Box::new(cleanup)),
        }
    }

    pub fn unsubscribe(mut self) {
        if let Some(cb) = self.cleanup.take() {
            cb();
        }
    }
}

impl Drop for ChannelEventUnsubscribe {
    fn drop(&mut self) {
        if let Some(cb) = self.cleanup.take() {
            cb();
        }
    }
}

pub type ChannelEventListener = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelWorkspace {
    pub id: String,
    pub name: String,
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub online: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_general: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelModelOption {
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
pub struct ChannelDispatchResult {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_all_passed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_count: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelCloseTaskResult {
    pub closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_worktree_decision: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_cleaned: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelPromoteTaskResult {
    pub project_id: String,
    pub project_name: String,
    pub target_root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub task_id: String,
    pub task_title: String,
    pub copied_plan: bool,
    pub copied_attachments_count: usize,
    pub has_summary: bool,
    pub source_closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_close_skipped_reason: Option<TaskPromotionCloseSkippedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_update_error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackendListScope {
    Open,
    Closed,
    All,
}

#[derive(Debug, Clone, Default)]
pub struct ListTasksBackendOptions {
    pub scope: Option<BackendListScope>,
    pub query: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CreateTaskBackendInput {
    pub initial_prompt: String,
    pub use_worktree: bool,
    pub mode: Option<TaskInteractionMode>,
}

#[derive(Debug, Clone)]
pub struct DispatchTurnBackendInput {
    pub text: String,
    pub mode: Option<TaskInteractionMode>,
    pub files: Option<Vec<StageUploadInput>>,
    pub runner_override: Option<ModelTarget>,
    pub skill_name: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SuggestDeliveryBackendOptions {
    pub target: Option<ModelTarget>,
    pub force: bool,
}

#[derive(Debug, Clone, Default)]
pub struct MergeTaskBackendOptions {
    pub commit_message: Option<String>,
    pub push: bool,
    pub remote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeTaskBackendResult {
    pub delivery: TaskDeliveryState,
    pub cascade_results: Vec<CascadeSyncItemResult>,
}

#[derive(Debug, Clone, Default)]
pub struct CommitBranchBackendOptions {
    pub commit_message: Option<String>,
    pub push: bool,
    pub remote: Option<String>,
    pub release_local_worktree: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitBranchBackendResult {
    pub delivery: TaskDeliveryState,
}

#[derive(Debug, Clone, Default)]
pub struct PushDeliveryBackendOptions {
    pub remote: Option<String>,
    pub expected_commit_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushDeliveryBackendResult {
    pub delivery: TaskDeliveryState,
}

#[derive(Debug, Clone, Default)]
pub struct CreatePrBackendOptions {
    pub commit_message: Option<String>,
    pub pr_title: Option<String>,
    pub pr_body: Option<String>,
    pub base_branch: Option<String>,
    pub release_local_worktree: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatePrBackendResult {
    pub delivery: TaskDeliveryState,
    pub pr: TaskPrLink,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncPrBackendResult {
    pub pr: TaskPrLink,
    pub merged: bool,
    pub cleaned_worktree: bool,
    pub retained_worktree: Option<bool>,
    pub retain_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncWorktreeBackendResult {
    pub synced: bool,
    pub conflict: bool,
    pub message: String,
}

#[derive(Debug, Clone, Default)]
pub struct CloseTaskBackendOptions {
    pub discard_worktree: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct PromoteTaskBackendOptions {
    pub title: Option<String>,
    pub close_source: Option<bool>,
}

/// Async workspace backend abstraction consumed by `ChannelController` and `FeishuChannelManager`.
///
/// Mirrors `ChannelWorkspaceBackend` in `src/hub/channels/workspace_backend.ts`.
pub trait ChannelWorkspaceBackend: Send + Sync {
    fn list_tasks<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        opts: ListTasksBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<Vec<TaskSummary>>>;

    fn read_task<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<TaskState>>>;

    fn create_task<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        input: CreateTaskBackendInput,
    ) -> BoxFuture<'a, MangosteenResult<String>>;

    fn dispatch_task_turn<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        input: DispatchTurnBackendInput,
    ) -> BoxFuture<'a, MangosteenResult<ChannelDispatchResult>>;

    fn cancel_task_run<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<bool>>;

    fn list_pending_elicitations<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
    ) -> BoxFuture<'a, MangosteenResult<Vec<PendingElicitationItem>>>;

    fn resolve_elicitation<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        run_id: &'a str,
        elicitation_id: &'a str,
        response: ElicitationResponsePayload,
    ) -> BoxFuture<'a, MangosteenResult<()>>;

    fn is_task_busy(&self, _root: &str, _task_id: &str) -> bool {
        false
    }

    fn get_active_task_ids_for_root(&self, _root: &str) -> Vec<String> {
        Vec::new()
    }

    fn list_skills<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
    ) -> BoxFuture<'a, MangosteenResult<Vec<DiscoveredSkill>>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn get_task_diff<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<TaskDiffResponse>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持查看 Diff",
            ))
        })
    }

    fn read_task_plan<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>> {
        Box::pin(async { Ok(None) })
    }

    fn set_task_mode<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _mode: TaskInteractionMode,
    ) -> BoxFuture<'a, MangosteenResult<()>> {
        Box::pin(async { Ok(()) })
    }

    fn suggest_delivery<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _opts: SuggestDeliveryBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<DeliverySuggestResponse>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持 AI 生成提交信息",
            ))
        })
    }

    fn merge_task_to_main<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _opts: MergeTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<MergeTaskBackendResult>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持合入主干",
            ))
        })
    }

    fn commit_task_attached_branch<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _opts: CommitBranchBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<CommitBranchBackendResult>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持直接提交附着分支",
            ))
        })
    }

    fn push_task_delivery<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _opts: PushDeliveryBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<PushDeliveryBackendResult>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持推送主干",
            ))
        })
    }

    fn create_task_pr<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _opts: CreatePrBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<CreatePrBackendResult>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持创建 PR",
            ))
        })
    }

    fn sync_task_pr<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<SyncPrBackendResult>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持同步 PR 状态",
            ))
        })
    }

    fn sync_worktree_with_main<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<SyncWorktreeBackendResult>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持同步主干",
            ))
        })
    }

    fn close_task<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _opts: CloseTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<ChannelCloseTaskResult>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持关闭任务",
            ))
        })
    }

    fn promote_general_task<'a>(
        &'a self,
        _source_ws: &'a ChannelWorkspace,
        _source_task_id: &'a str,
        _target_ws: &'a ChannelWorkspace,
        _opts: PromoteTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<ChannelPromoteTaskResult>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前后端不支持将通用会话转入项目",
            ))
        })
    }

    fn read_attachment<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _attachment: &'a AttachmentMeta,
    ) -> BoxFuture<'a, MangosteenResult<Option<Vec<u8>>>> {
        Box::pin(async { Ok(None) })
    }

    /// Returns `Some(models)` when the backend owns a per-node model catalog,
    /// or `None` to fall back to `ChannelControllerDeps::list_models`.
    fn list_models_for_node(&self, _node_id: &str) -> Option<Vec<ChannelModelOption>> {
        None
    }

    fn get_node_display_name(&self, _node_id: &str) -> Option<String> {
        None
    }

    /// Subscribes to Hub / Executor / NodeTunnel runtime events (`Value` JSON matching TS events).
    fn subscribe(&self, _listener: ChannelEventListener) -> ChannelEventUnsubscribe {
        ChannelEventUnsubscribe::noop()
    }
}

/// Filters installed harnesses and visible models into channel-selectable `ChannelModelOption` items.
pub fn visible_models_from_harnesses(
    harnesses: &[HarnessInfo],
    visibility: Option<&HubModelVisibilityConfig>,
) -> Vec<ChannelModelOption> {
    let mut out = Vec::new();
    for harness in harnesses {
        if !harness.installed || is_harness_disabled(visibility, harness.id) {
            continue;
        }
        for model in get_visible_models_for_harness(harness, visibility) {
            out.push(ChannelModelOption {
                harness: harness.id,
                harness_label: harness.label.clone(),
                model: model.id.clone(),
                label: model
                    .label
                    .clone()
                    .filter(|l| !l.is_empty())
                    .unwrap_or_else(|| model.id.clone()),
                supported_efforts: model
                    .supported_efforts
                    .clone()
                    .filter(|efforts| !efforts.is_empty()),
                default_effort: model.default_effort,
                effort_locked: (model.effort_locked == Some(true)).then_some(true),
            });
        }
    }
    out
}
