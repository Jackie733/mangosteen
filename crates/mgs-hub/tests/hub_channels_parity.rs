//! Comprehensive parity tests for `mgs_hub::channels` covering:
//! 1. Native Feishu `pbbp2.Frame` & `pbbp2.Header` Protobuf encode/decode & fragment reassembly
//! 2. Live local mock Feishu WebSocket + OpenAPI HTTP server end-to-end protocol test
//!    (endpoint negotiation, ping/pong, fragmented event & card delivery + immediate ACK frames,
//!    tenant access token caching + auto-refresh, IM create/reply/patch/reaction/image/file/download)
//! 3. Feishu Interactive Card Schema 2.0 rendering across all 13 card payloads
//! 4. Slash command router + Markdown/rich-block degradation + natural delivery guardrails + elicitation parsing
//! 5. Channel store `0o600` persistence, dedup TTL, insertion-order trimming, per-node model overrides
//! 6. Full mock-backend `ChannelController` flows (focus, quoting, slash commands, elicitations,
//!    throttled progress patching, result cards with images, delivery & promote card actions, offline guards)
//! 7. `FeishuChannelManager` lifecycle (`0o600` secrets, validation, hot `defaultProjectId` update,
//!    stale callback generation guard, env precedence & fail-closed invalid env, `clear_focus` conflict)

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{Message as AxumWsMsg, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use mgs_core::engine::TaskDiffResponse;
use mgs_hub::channels::cards::{
    AttentionCardPayload, CardToastType, ChannelCardActionResult, ChannelCardPayload,
    ChannelOutboundMessage, CloseConfirmCardPayload, DeliverCardExistingPr, DeliverCardMode,
    DeliverCardPayload, DeliverCardPhase, DeliverTargetCheckedOutIn, DiffCardFileItem,
    DiffCardPayload, ElicitationCardPayload, ModelsCardItem, ModelsCardPayload, PlanCardPayload,
    ProgressCardKind, ProgressCardPayload, ProgressCardPhase, ProjectsCardItem,
    ProjectsCardPayload, PromoteCardPayload, PromoteCardPhase, PromoteCardProjectItem,
    ResultCardAction, ResultCardImage, ResultCardPayload, ResultCardStatus, StatusCardPayload,
    TasksCardItem, TasksCardPayload,
};
use mgs_hub::channels::channel_store::{
    ChannelStore, MessageRef, OutboundKind, TaskRef, parse_channel_state,
};
use mgs_hub::channels::controller::{
    ChannelAttentionEvent, ChannelCardActionContext, ChannelController, ChannelControllerDeps,
    ChannelTransport, InboundMessage, InboundResource,
};
#[cfg(unix)]
use mgs_hub::channels::feishu::feishu_secret_path_in_hub;
use mgs_hub::channels::feishu::{
    FeishuClientOptions, FeishuConfig, FeishuConnectionCallbacks, FeishuEnvConfig,
    FeishuOpenApiClient, FeishuSendError, StartFeishuChannelDeps, extract_card_action_context,
    extract_card_action_value, read_feishu_secret_in_hub, start_feishu_channel_with_options,
    to_inbound_message, to_menu_inbound_message,
};
use mgs_hub::channels::feishu_cards::{build_card_action_http_response, render_feishu_card};
use mgs_hub::channels::feishu_manager::{
    FeishuChannelManager, FeishuChannelManagerOptions, FeishuConfigSource, FeishuConnectionState,
    FeishuManagerChannelDeps, FeishuSettingsUpdate, ManagedFeishuChannel,
};
use mgs_hub::channels::feishu_proto::{
    FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, FragmentCache, HEADER_BIZ_RT, HEADER_MESSAGE_ID,
    HEADER_SEQ, HEADER_SUM, HEADER_TRACE_ID, HEADER_TYPE, MSG_TYPE_CARD, MSG_TYPE_EVENT,
    MSG_TYPE_PING, MSG_TYPE_PONG, PbFrame, PbHeader, WS_ERR_AUTH_FAILED, WsAckPayload,
    WsClientConfig,
};
use mgs_hub::channels::format::{
    ToolProgressInput, degrade_rich_fences_for_feishu, detect_natural_delivery_intent,
    extract_markdown_outline, format_elicitation, format_tool_progress_label,
    parse_elicitation_answer, parse_elicitation_form_values, sanitize_markdown_for_feishu,
    split_markdown_chunks, strip_local_path_prefix,
};
use mgs_hub::channels::router::{
    ChannelIntent, CoreAgentSlashCommand, DeliverIntentMode, ModelSlotScope, PlanSubcommand,
    parse_channel_text,
};
use mgs_hub::channels::workspace_backend::{
    BackendListScope, BoxFuture, ChannelCloseTaskResult, ChannelDispatchResult,
    ChannelEventListener, ChannelEventUnsubscribe, ChannelModelOption, ChannelPromoteTaskResult,
    ChannelWorkspace, ChannelWorkspaceBackend, CloseTaskBackendOptions, CommitBranchBackendOptions,
    CommitBranchBackendResult, CreatePrBackendOptions, CreatePrBackendResult,
    CreateTaskBackendInput, DispatchTurnBackendInput, ListTasksBackendOptions,
    MergeTaskBackendOptions, MergeTaskBackendResult, PromoteTaskBackendOptions,
    PushDeliveryBackendOptions, PushDeliveryBackendResult, SuggestDeliveryBackendOptions,
    SyncPrBackendResult, SyncWorktreeBackendResult,
};
use mgs_protocol::{
    AgentRunRecord, AttachmentMeta, DeliverySuggestResponse, DiscoveredSkill, ElicitationAction,
    ElicitationField, ElicitationResponsePayload, ElicitationValue, GENERAL_WORKSPACE_ID,
    GitRemoteProvider, HarnessId, MangosteenError, MangosteenErrorCode, MangosteenResult,
    ModelTarget, PendingElicitationItem, ReasoningEffort, ReviewVerdict, SkillSource,
    TaskBranchMode, TaskDeliveryState, TaskDerivedStatus, TaskInteractionMode, TaskMessage,
    TaskPrLink, TaskState, TaskStatus, TaskSummary,
};
use serde_json::{Map, Value, json};
use tempfile::TempDir;
use tokio::sync::{Notify, mpsc};

// ---------------------------------------------------------------------------
// Test Helpers: Mock Workspace Backend & Recording Transport
// ---------------------------------------------------------------------------

fn sample_general_ws() -> ChannelWorkspace {
    ChannelWorkspace {
        id: GENERAL_WORKSPACE_ID.to_string(),
        name: "通用会话".to_string(),
        root: "/tmp/general".to_string(),
        node_id: None,
        node_name: None,
        online: Some(true),
        is_general: Some(true),
    }
}

fn sample_project_ws(id: &str, name: &str, root: &str) -> ChannelWorkspace {
    ChannelWorkspace {
        id: id.to_string(),
        name: name.to_string(),
        root: root.to_string(),
        node_id: None,
        node_name: None,
        online: Some(true),
        is_general: Some(false),
    }
}

fn make_task_state(id: &str, title: &str, worktree_enabled: bool) -> TaskState {
    serde_json::from_value(json!({
        "schemaVersion": 2,
        "id": id,
        "title": title,
        "status": "open",
        "mode": "auto",
        "tier": "standard",
        "revision": 1,
        "createdAt": 1_700_000_000_000i64,
        "updatedAt": 1_700_000_000_000i64,
        "worktree": {
            "enabled": worktree_enabled,
            "branchMode": worktree_enabled.then_some("spawn"),
            "branch": worktree_enabled.then(|| format!("mgs/{id}")),
            "path": worktree_enabled.then(|| format!("/tmp/wt/{id}")),
            "baseBranch": worktree_enabled.then_some("main"),
            "baseHead": worktree_enabled.then_some("abc1234567890")
        },
        "messages": [],
        "runs": [],
        "queuedTurns": []
    }))
    .expect("valid mock TaskState")
}

fn make_task_summary(task: &TaskState, has_pending_el: bool) -> TaskSummary {
    let derived = if task.status == TaskStatus::Closed {
        "closed"
    } else {
        "idle"
    };
    let status = if task.status == TaskStatus::Closed {
        "closed"
    } else {
        "open"
    };
    let mode = if task.mode == TaskInteractionMode::Plan {
        "plan"
    } else {
        "auto"
    };
    serde_json::from_value(json!({
        "id": task.id,
        "title": task.title,
        "status": status,
        "mode": mode,
        "tier": "standard",
        "createdAt": task.created_at,
        "updatedAt": task.updated_at,
        "branch": task.worktree.branch,
        "baseBranch": task.worktree.base_branch,
        "worktreePath": task.worktree.path,
        "hasPlan": false,
        "messageCount": task.messages.len(),
        "queuedCount": task.queued_turns.len(),
        "hasDelivery": task.delivery.is_some(),
        "derivedStatus": derived,
        "isRunning": false,
        "waitingElicitationCount": if has_pending_el { 1 } else { 0 }
    }))
    .expect("valid mock TaskSummary")
}

fn make_elicitation_field(val: Value) -> ElicitationField {
    serde_json::from_value(val).expect("valid mock ElicitationField")
}

fn make_pending_elicitation(val: Value) -> PendingElicitationItem {
    serde_json::from_value(val).expect("valid mock PendingElicitationItem")
}

#[derive(Default)]
struct MockBackendState {
    tasks: HashMap<String, TaskState>,
    plans: HashMap<String, String>,
    attachments: HashMap<String, Vec<u8>>,
    elicitations: Vec<PendingElicitationItem>,
    resolved_elicitations: Vec<(String, String, ElicitationResponsePayload)>,
    dispatched_turns: Vec<(String, DispatchTurnBackendInput)>,
    created_tasks: Vec<(String, CreateTaskBackendInput)>,
    listeners: Vec<ChannelEventListener>,
    diff_override: Option<TaskDiffResponse>,
    merge_error: Option<MangosteenError>,
    merge_push_failed: bool,
    skills: Vec<DiscoveredSkill>,
    next_task_seq: usize,
}

#[derive(Clone, Default)]
struct MockBackend {
    state: Arc<StdMutex<MockBackendState>>,
}

impl MockBackend {
    fn new() -> Self {
        Self::default()
    }

    fn insert_task(&self, root: &str, task: TaskState) {
        let key = format!("{root}::{}", task.id);
        self.state.lock().unwrap().tasks.insert(key, task);
    }

    fn set_plan(&self, root: &str, task_id: &str, content: &str) {
        let key = format!("{root}::{task_id}");
        self.state
            .lock()
            .unwrap()
            .plans
            .insert(key, content.to_string());
    }

    fn add_elicitation(&self, item: PendingElicitationItem) {
        self.state.lock().unwrap().elicitations.push(item);
    }

    fn emit(&self, event: Value) {
        let listeners = self.state.lock().unwrap().listeners.clone();
        for l in listeners {
            l(event.clone());
        }
    }

    fn default_diff(task: &TaskState) -> TaskDiffResponse {
        serde_json::from_value(json!({
            "taskId": task.id,
            "codeRoot": task.worktree.path.as_deref().unwrap_or("/tmp/demo"),
            "isWorktree": task.worktree.enabled,
            "branchMode": task.worktree.branch_mode,
            "branch": task.worktree.branch,
            "baseBranch": task.worktree.base_branch,
            "baseHead": task.worktree.base_head.as_deref().unwrap_or("abc1234"),
            "currentBaseBranchHead": "abc1234",
            "behindCommits": 0,
            "mainDirty": false,
            "mainDirtyFilesCount": 0,
            "targetWorktreeDirty": false,
            "targetWorktreeDirtyFilesCount": 0,
            "targetBranchCheckedOutIn": "main",
            "hasOriginRemote": true,
            "remoteProvider": "github",
            "remoteRepo": "acme/demo",
            "suggestedCommitMessage": format!("feat: {}", task.title),
            "suggestedPrTitle": format!("feat: {}", task.title),
            "diffStats": {
                "filesChanged": 2,
                "additions": 45,
                "deletions": 10
            },
            "observation": {
                "isGitRepo": true,
                "head": "def5678",
                "fingerprint": "fp-1",
                "dirty": true,
                "files": [
                    { "path": "src/main.rs", "status": "M", "staged": false, "unstaged": true, "additions": 30, "deletions": 5 },
                    { "path": "src/lib.rs", "status": "M", "staged": false, "unstaged": true, "additions": 15, "deletions": 5 }
                ],
                "filesScope": "baseline-relative",
                "diff": "+fn ok() {}\n",
                "diffBytes": 12,
                "diffTruncated": false,
                "diffStatus": "captured",
                "baselineAvailable": true,
                "capturedAt": 1_700_000_000_000i64
            },
            "wipCheckpoints": []
        }))
        .expect("valid mock TaskDiffResponse")
    }
}

impl ChannelWorkspaceBackend for MockBackend {
    fn list_tasks<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        opts: ListTasksBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<Vec<TaskSummary>>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let guard = state.lock().unwrap();
            let prefix = format!("{}::", ws.root);
            let mut out = Vec::new();
            for (k, t) in &guard.tasks {
                if !k.starts_with(&prefix) {
                    continue;
                }
                if matches!(opts.scope, Some(BackendListScope::Open))
                    && t.status == TaskStatus::Closed
                {
                    continue;
                }
                let has_el = guard
                    .elicitations
                    .iter()
                    .any(|e| e.root == ws.root && e.task_id == t.id);
                out.push(make_task_summary(t, has_el));
            }
            out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
            Ok(out)
        })
    }

    fn read_task<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<TaskState>>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let key = format!("{}::{task_id}", ws.root);
            Ok(state.lock().unwrap().tasks.get(&key).cloned())
        })
    }

    fn create_task<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        input: CreateTaskBackendInput,
    ) -> BoxFuture<'a, MangosteenResult<String>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut guard = state.lock().unwrap();
            guard.next_task_seq += 1;
            let id = format!("task-20261230{:04}", guard.next_task_seq);
            let mut task = make_task_state(&id, &input.initial_prompt, input.use_worktree);
            if let Some(m) = input.mode {
                task.mode = m;
            }
            guard.created_tasks.push((ws.id.clone(), input));
            guard.tasks.insert(format!("{}::{id}", ws.root), task);
            Ok(id)
        })
    }

    fn dispatch_task_turn<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        input: DispatchTurnBackendInput,
    ) -> BoxFuture<'a, MangosteenResult<ChannelDispatchResult>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut guard = state.lock().unwrap();
            let attachment_count = input.files.as_ref().map(|f| f.len());
            guard.dispatched_turns.push((task_id.to_string(), input));
            let key = format!("{}::{task_id}", ws.root);
            if let Some(t) = guard.tasks.get_mut(&key) {
                t.updated_at += 1;
            }
            Ok(ChannelDispatchResult {
                kind: "started".to_string(),
                run_id: Some("run-mock-1".to_string()),
                checks_all_passed: None,
                attachment_count,
            })
        })
    }

    fn cancel_task_run<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<bool>> {
        Box::pin(async { Ok(true) })
    }

    fn list_pending_elicitations<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
    ) -> BoxFuture<'a, MangosteenResult<Vec<PendingElicitationItem>>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            Ok(state
                .lock()
                .unwrap()
                .elicitations
                .iter()
                .filter(|e| e.root == ws.root)
                .cloned()
                .collect())
        })
    }

    fn resolve_elicitation<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        run_id: &'a str,
        elicitation_id: &'a str,
        response: ElicitationResponsePayload,
    ) -> BoxFuture<'a, MangosteenResult<()>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut guard = state.lock().unwrap();
            guard
                .elicitations
                .retain(|e| e.elicitation_id != elicitation_id);
            guard.resolved_elicitations.push((
                run_id.to_string(),
                elicitation_id.to_string(),
                response,
            ));
            Ok(())
        })
    }

    fn list_skills<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
    ) -> BoxFuture<'a, MangosteenResult<Vec<DiscoveredSkill>>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move { Ok(state.lock().unwrap().skills.clone()) })
    }

    fn get_task_diff<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<TaskDiffResponse>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let guard = state.lock().unwrap();
            if let Some(ref ov) = guard.diff_override {
                return Ok(ov.clone());
            }
            let key = format!("{}::{task_id}", ws.root);
            let task = guard
                .tasks
                .get(&key)
                .ok_or_else(|| MangosteenError::new(MangosteenErrorCode::NotFound, "not found"))?;
            Ok(Self::default_diff(task))
        })
    }

    fn read_task_plan<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let key = format!("{}::{task_id}", ws.root);
            Ok(state.lock().unwrap().plans.get(&key).cloned())
        })
    }

    fn set_task_mode<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        mode: TaskInteractionMode,
    ) -> BoxFuture<'a, MangosteenResult<()>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let key = format!("{}::{task_id}", ws.root);
            if let Some(t) = state.lock().unwrap().tasks.get_mut(&key) {
                t.mode = mode;
            }
            Ok(())
        })
    }

    fn suggest_delivery<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _opts: SuggestDeliveryBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<DeliverySuggestResponse>> {
        Box::pin(async {
            let resp: DeliverySuggestResponse = serde_json::from_value(json!({
                "subject": "feat: ai generated commit message",
                "body": "Body details",
                "prBody": "## Summary\n- AI generated PR body",
                "source": "model",
                "fingerprint": "fp-1"
            }))
            .expect("valid DeliverySuggestResponse");
            Ok(resp)
        })
    }

    fn merge_task_to_main<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: MergeTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<MergeTaskBackendResult>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut guard = state.lock().unwrap();
            if let Some(err) = guard.merge_error.clone() {
                return Err(err);
            }
            let pushed = if opts.push {
                Some(!guard.merge_push_failed)
            } else {
                None
            };
            let push_error = if opts.push && guard.merge_push_failed {
                Some("remote rejected push".to_string())
            } else {
                None
            };
            let delivery: TaskDeliveryState = serde_json::from_value(json!({
                "mode": "local_merge",
                "commitHash": "deadbeef12345678",
                "shortHash": "deadbeef",
                "commitMessage": opts.commit_message,
                "deliveredAt": 1_700_000_001_000i64,
                "targetBranch": "main",
                "filesCount": 2,
                "pushedToRemote": pushed,
                "pushRemote": "origin",
                "pushedAt": pushed.filter(|&b| b).map(|_| 1_700_000_001_000i64),
                "pushError": push_error
            }))
            .expect("valid TaskDeliveryState");
            let key = format!("{}::{task_id}", ws.root);
            if let Some(t) = guard.tasks.get_mut(&key) {
                t.delivery = Some(delivery.clone());
                t.status = TaskStatus::Closed;
            }
            Ok(MergeTaskBackendResult {
                delivery,
                cascade_results: Vec::new(),
            })
        })
    }

    fn commit_task_attached_branch<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: CommitBranchBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<CommitBranchBackendResult>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let delivery: TaskDeliveryState = serde_json::from_value(json!({
                "mode": "branch_commit",
                "commitHash": "cafebabe12345678",
                "shortHash": "cafebabe",
                "commitMessage": opts.commit_message,
                "deliveredAt": 1_700_000_001_000i64,
                "targetBranch": "feat/attached",
                "filesCount": 3,
                "pushedToRemote": opts.push.then_some(true),
                "pushRemote": "origin"
            }))
            .expect("valid TaskDeliveryState");
            let key = format!("{}::{task_id}", ws.root);
            if let Some(t) = state.lock().unwrap().tasks.get_mut(&key) {
                t.delivery = Some(delivery.clone());
                if opts.release_local_worktree != Some(false) {
                    t.status = TaskStatus::Closed;
                }
            }
            Ok(CommitBranchBackendResult { delivery })
        })
    }

    fn push_task_delivery<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        _opts: PushDeliveryBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<PushDeliveryBackendResult>> {
        Box::pin(async {
            let delivery: TaskDeliveryState = serde_json::from_value(json!({
                "mode": "local_merge",
                "commitHash": "deadbeef12345678",
                "shortHash": "deadbeef",
                "commitMessage": "feat: retry push",
                "deliveredAt": 1_700_000_001_000i64,
                "targetBranch": "main",
                "filesCount": 2,
                "pushedToRemote": true,
                "pushRemote": "origin"
            }))
            .expect("valid TaskDeliveryState");
            Ok(PushDeliveryBackendResult { delivery })
        })
    }

    fn create_task_pr<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        opts: CreatePrBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<CreatePrBackendResult>> {
        Box::pin(async move {
            let pr: TaskPrLink = serde_json::from_value(json!({
                "provider": "github",
                "repo": "acme/demo",
                "number": 77,
                "url": "https://github.com/acme/demo/pull/77",
                "headBranch": "mgs/task-1",
                "baseBranch": "main",
                "state": "open",
                "title": opts.pr_title.unwrap_or_else(|| "PR Title".to_string()),
                "createdAt": 1_700_000_001_000i64,
                "updatedAt": 1_700_000_001_000i64
            }))
            .expect("valid TaskPrLink");
            let delivery: TaskDeliveryState = serde_json::from_value(json!({
                "mode": "pr",
                "commitHash": "11223344",
                "shortHash": "11223344",
                "commitMessage": opts.commit_message,
                "deliveredAt": 1_700_000_001_000i64,
                "targetBranch": "main",
                "filesCount": 2,
                "pushedToRemote": true,
                "pushRemote": "origin",
                "pr": pr
            }))
            .expect("valid TaskDeliveryState");
            Ok(CreatePrBackendResult { delivery, pr })
        })
    }

    fn sync_task_pr<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<SyncPrBackendResult>> {
        Box::pin(async {
            let pr: TaskPrLink = serde_json::from_value(json!({
                "provider": "github",
                "repo": "acme/demo",
                "number": 77,
                "url": "https://github.com/acme/demo/pull/77",
                "headBranch": "mgs/task-1",
                "baseBranch": "main",
                "state": "merged",
                "title": "Merged PR",
                "createdAt": 1_700_000_001_000i64,
                "updatedAt": 1_700_000_002_000i64
            }))
            .expect("valid TaskPrLink");
            Ok(SyncPrBackendResult {
                pr,
                merged: true,
                cleaned_worktree: true,
                retained_worktree: None,
                retain_reason: None,
            })
        })
    }

    fn sync_worktree_with_main<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<SyncWorktreeBackendResult>> {
        Box::pin(async {
            Ok(SyncWorktreeBackendResult {
                synced: true,
                conflict: false,
                message: "已同步最新主干".to_string(),
            })
        })
    }

    fn close_task<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: CloseTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<ChannelCloseTaskResult>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let key = format!("{}::{task_id}", ws.root);
            if let Some(t) = state.lock().unwrap().tasks.get_mut(&key) {
                t.status = TaskStatus::Closed;
            }
            Ok(ChannelCloseTaskResult {
                closed: true,
                needs_worktree_decision: None,
                message: None,
                worktree_cleaned: Some(opts.discard_worktree.unwrap_or(true)),
            })
        })
    }

    fn promote_general_task<'a>(
        &'a self,
        _source_ws: &'a ChannelWorkspace,
        _source_task_id: &'a str,
        target_ws: &'a ChannelWorkspace,
        opts: PromoteTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<ChannelPromoteTaskResult>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut guard = state.lock().unwrap();
            let new_id = "task-202612309001".to_string();
            let task = make_task_state(&new_id, "Promoted Task", true);
            guard
                .tasks
                .insert(format!("{}::{new_id}", target_ws.root), task);
            Ok(ChannelPromoteTaskResult {
                project_id: target_ws.id.clone(),
                project_name: target_ws.name.clone(),
                target_root: target_ws.root.clone(),
                node_id: target_ws.node_id.clone(),
                task_id: new_id,
                task_title: "Promoted Task".to_string(),
                copied_plan: true,
                copied_attachments_count: 1,
                has_summary: true,
                source_closed: opts.close_source.unwrap_or(true),
                source_close_skipped_reason: None,
                source_update_error: None,
            })
        })
    }

    fn read_attachment<'a>(
        &'a self,
        _ws: &'a ChannelWorkspace,
        _task_id: &'a str,
        attachment: &'a AttachmentMeta,
    ) -> BoxFuture<'a, MangosteenResult<Option<Vec<u8>>>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            Ok(state
                .lock()
                .unwrap()
                .attachments
                .get(&attachment.id)
                .cloned())
        })
    }

    fn subscribe(&self, listener: ChannelEventListener) -> ChannelEventUnsubscribe {
        self.state.lock().unwrap().listeners.push(listener);
        ChannelEventUnsubscribe::noop()
    }
}

type UploadedImageLog = Arc<StdMutex<Vec<(String, Vec<u8>)>>>;

#[derive(Clone, Default)]
struct RecordingTransport {
    sent: Arc<StdMutex<Vec<(String, ChannelOutboundMessage)>>>,
    patched: Arc<StdMutex<Vec<(String, ChannelOutboundMessage)>>>,
    uploaded_images: UploadedImageLog,
    seq: Arc<AtomicUsize>,
    notify: Arc<Notify>,
}

impl RecordingTransport {
    fn new() -> Self {
        Self::default()
    }

    fn sent_messages(&self) -> Vec<(String, ChannelOutboundMessage)> {
        self.sent.lock().unwrap().clone()
    }

    fn patched_messages(&self) -> Vec<(String, ChannelOutboundMessage)> {
        self.patched.lock().unwrap().clone()
    }
}

impl ChannelTransport for RecordingTransport {
    fn send<'a>(
        &'a self,
        message: ChannelOutboundMessage,
        _uuid: String,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>> {
        let sent = Arc::clone(&self.sent);
        let seq = Arc::clone(&self.seq);
        let notify = Arc::clone(&self.notify);
        Box::pin(async move {
            let n = seq.fetch_add(1, Ordering::Relaxed) + 1;
            let mid = format!("om_msg_{n}");
            sent.lock().unwrap().push((mid.clone(), message));
            notify.notify_waiters();
            Ok(Some(mid))
        })
    }

    fn supports_update_message(&self) -> bool {
        true
    }

    fn update_message<'a>(
        &'a self,
        message_id: &'a str,
        message: ChannelOutboundMessage,
    ) -> BoxFuture<'a, MangosteenResult<bool>> {
        let patched = Arc::clone(&self.patched);
        let notify = Arc::clone(&self.notify);
        Box::pin(async move {
            patched
                .lock()
                .unwrap()
                .push((message_id.to_string(), message));
            notify.notify_waiters();
            Ok(true)
        })
    }

    fn supports_upload_image(&self) -> bool {
        true
    }

    fn upload_image<'a>(
        &'a self,
        bytes: Vec<u8>,
        name: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>> {
        let uploaded = Arc::clone(&self.uploaded_images);
        Box::pin(async move {
            uploaded.lock().unwrap().push((name.to_string(), bytes));
            Ok(Some("img_v3_uploaded_1".to_string()))
        })
    }

    fn supports_download_resource(&self) -> bool {
        true
    }

    fn download_resource<'a>(
        &'a self,
        _message_id: &'a str,
        _resource: &'a InboundResource,
    ) -> BoxFuture<'a, MangosteenResult<Vec<u8>>> {
        let png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        Box::pin(async move { Ok(png) })
    }
}

// ---------------------------------------------------------------------------
// 1. pbbp2 Protobuf Roundtrip & Fragment Reassembly Tests
// ---------------------------------------------------------------------------

#[test]
fn pbbp2_frame_protobuf_roundtrip_and_fragment_cache() {
    let original = PbFrame {
        seq_id: 987_654_321,
        log_id: 123_456_789,
        service: 42,
        method: FRAME_METHOD_DATA,
        headers: vec![
            PbHeader::new(HEADER_TYPE, MSG_TYPE_CARD),
            PbHeader::new(HEADER_MESSAGE_ID, "msg-proto-1"),
            PbHeader::new(HEADER_SUM, "2"),
            PbHeader::new(HEADER_SEQ, "0"),
            PbHeader::new(HEADER_TRACE_ID, "trace-xyz"),
        ],
        payload_encoding: Some("json".to_string()),
        payload_type: Some("application/json".to_string()),
        payload: Some(b"{\"hello\":\"world\"}".to_vec()),
        log_id_new: Some("log-new-99".to_string()),
    };

    let encoded = original.encode_bytes();
    let decoded = PbFrame::decode_bytes(&encoded).expect("decode pbbp2 frame");
    assert_eq!(decoded, original);
    assert_eq!(decoded.header(HEADER_TYPE), Some(MSG_TYPE_CARD));
    assert_eq!(decoded.header(HEADER_TRACE_ID), Some("trace-xyz"));

    // Ping & Pong frames
    let ping = PbFrame::build_ping(42);
    assert_eq!(ping.method, FRAME_METHOD_CONTROL);
    assert_eq!(ping.service, 42);
    assert_eq!(ping.header(HEADER_TYPE), Some(MSG_TYPE_PING));

    let cfg = WsClientConfig {
        reconnect_count: 5,
        reconnect_interval: 15,
        reconnect_nonce: 3,
        ping_interval: 20,
    };
    let pong = PbFrame::build_pong(42, &cfg);
    let pong_dec = PbFrame::decode_bytes(&pong.encode_bytes()).unwrap();
    assert_eq!(pong_dec.header(HEADER_TYPE), Some(MSG_TYPE_PONG));
    let parsed_cfg: WsClientConfig =
        serde_json::from_slice(pong_dec.payload.as_deref().unwrap()).unwrap();
    assert_eq!(parsed_cfg, cfg);

    // ACK frame with base64 JSON data (used by card callbacks)
    let card_resp = json!({ "toast": { "type": "success", "content": "OK" } });
    let ack = original.build_ack(200, Some(&card_resp), 17);
    let ack_dec = PbFrame::decode_bytes(&ack.encode_bytes()).unwrap();
    assert_eq!(ack_dec.seq_id, original.seq_id);
    assert_eq!(ack_dec.header(HEADER_TYPE), Some(MSG_TYPE_CARD));
    assert_eq!(ack_dec.header(HEADER_BIZ_RT), Some("17"));
    let ack_payload: WsAckPayload =
        serde_json::from_slice(ack_dec.payload.as_deref().unwrap()).unwrap();
    assert_eq!(ack_payload.code, 200);
    assert_eq!(ack_payload.decode_data_json(), Some(card_resp));

    // FragmentCache out-of-order reassembly
    let mut cache = FragmentCache::new();
    let full = br#"{"header":{"event_type":"im.message.receive_v1"},"event":{"k":123}}"#;
    let p0 = &full[..20];
    let p1 = &full[20..42];
    let p2 = &full[42..];
    assert!(cache.merge("m1", 3, 2, p2).unwrap().is_none());
    assert!(cache.merge("m1", 3, 0, p0).unwrap().is_none());
    let merged = cache.merge("m1", 3, 1, p1).unwrap().expect("merged json");
    assert_eq!(merged["header"]["event_type"], "im.message.receive_v1");
    assert_eq!(merged["event"]["k"], 123);

    // Malformed fragment metadata
    assert!(cache.merge("bad", 0, 0, b"{}").is_err());
    assert!(cache.merge("bad", 2, 2, b"{}").is_err());
    assert!(cache.merge("m2", 2, 0, b"{\"a\":").unwrap().is_none());
    assert!(cache.merge("m2", 3, 1, b"1}").is_err());
}

// ---------------------------------------------------------------------------
// 2. Live Local Mock Feishu WS + OpenAPI HTTP Server End-to-End Test
// ---------------------------------------------------------------------------

struct MockFeishuServerState {
    addr: StdMutex<Option<SocketAddr>>,
    token_requests: AtomicUsize,
    fail_token_once: AtomicBool,
    endpoint_calls: AtomicUsize,
    endpoint_fail_auth: AtomicBool,
    sent_messages: StdMutex<Vec<Value>>,
    replied_messages: StdMutex<Vec<(String, Value)>>,
    patched_messages: StdMutex<Vec<(String, Value)>>,
    reactions: StdMutex<Vec<(String, Value)>>,
    uploaded_images: StdMutex<Vec<Vec<u8>>>,
    uploaded_files: StdMutex<Vec<Vec<u8>>>,
    ws_pings_received: AtomicUsize,
    ws_acks_received: StdMutex<Vec<PbFrame>>,
    ws_push_tx: StdMutex<Option<mpsc::UnboundedSender<PbFrame>>>,
    ws_connected_notify: Notify,
    ws_ack_notify: Notify,
    ws_ping_notify: Notify,
    message_sent_notify: Notify,
}

impl MockFeishuServerState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            addr: StdMutex::new(None),
            token_requests: AtomicUsize::new(0),
            fail_token_once: AtomicBool::new(false),
            endpoint_calls: AtomicUsize::new(0),
            endpoint_fail_auth: AtomicBool::new(false),
            sent_messages: StdMutex::new(Vec::new()),
            replied_messages: StdMutex::new(Vec::new()),
            patched_messages: StdMutex::new(Vec::new()),
            reactions: StdMutex::new(Vec::new()),
            uploaded_images: StdMutex::new(Vec::new()),
            uploaded_files: StdMutex::new(Vec::new()),
            ws_pings_received: AtomicUsize::new(0),
            ws_acks_received: StdMutex::new(Vec::new()),
            ws_push_tx: StdMutex::new(None),
            ws_connected_notify: Notify::new(),
            ws_ack_notify: Notify::new(),
            ws_ping_notify: Notify::new(),
            message_sent_notify: Notify::new(),
        })
    }
}

async fn mock_tenant_token(
    State(st): State<Arc<MockFeishuServerState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    assert_eq!(body["app_id"], "cli_mock123456");
    assert_eq!(body["app_secret"], "sec_mock_secret");
    let count = st.token_requests.fetch_add(1, Ordering::SeqCst) + 1;
    Json(json!({
        "code": 0,
        "msg": "ok",
        "tenant_access_token": format!("t-mock-token-{count}"),
        "expire": 7200
    }))
}

async fn mock_ws_endpoint(
    State(st): State<Arc<MockFeishuServerState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    st.endpoint_calls.fetch_add(1, Ordering::SeqCst);
    assert_eq!(
        headers.get("locale").and_then(|v| v.to_str().ok()),
        Some("zh")
    );
    assert_eq!(body["AppID"], "cli_mock123456");
    assert_eq!(body["AppSecret"], "sec_mock_secret");
    if st.endpoint_fail_auth.load(Ordering::SeqCst) {
        return Json(json!({
            "code": WS_ERR_AUTH_FAILED,
            "msg": "auth failed"
        }));
    }
    let addr = st.addr.lock().unwrap().unwrap();
    Json(json!({
        "code": 0,
        "msg": "ok",
        "data": {
            "URL": format!("ws://{addr}/ws?device_id=dev-test-1&service_id=777"),
            "ClientConfig": {
                "ReconnectCount": 3,
                "ReconnectInterval": 1,
                "ReconnectNonce": 0,
                "PingInterval": 1
            }
        }
    }))
}

async fn mock_ws_upgrade(
    State(st): State<Arc<MockFeishuServerState>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_mock_ws(st, socket))
}

async fn handle_mock_ws(st: Arc<MockFeishuServerState>, mut socket: WebSocket) {
    let (tx, mut rx) = mpsc::unbounded_channel::<PbFrame>();
    *st.ws_push_tx.lock().unwrap() = Some(tx);
    st.ws_connected_notify.notify_waiters();

    loop {
        tokio::select! {
            outbound = rx.recv() => {
                let Some(frame) = outbound else { break };
                if socket.send(AxumWsMsg::Binary(frame.encode_bytes().into())).await.is_err() {
                    break;
                }
            }
            inbound = socket.recv() => {
                let Some(Ok(msg)) = inbound else { break };
                if let AxumWsMsg::Binary(bytes) = msg
                    && let Ok(frame) = PbFrame::decode_bytes(&bytes)
                {
                    if frame.method == FRAME_METHOD_CONTROL && frame.header(HEADER_TYPE) == Some(MSG_TYPE_PING) {
                        st.ws_pings_received.fetch_add(1, Ordering::SeqCst);
                        st.ws_ping_notify.notify_waiters();
                        let updated_cfg = WsClientConfig {
                            reconnect_count: 5,
                            reconnect_interval: 1,
                            reconnect_nonce: 0,
                            ping_interval: 2,
                        };
                        let pong = PbFrame::build_pong(frame.service, &updated_cfg);
                        let _ = socket.send(AxumWsMsg::Binary(pong.encode_bytes().into())).await;
                    } else if frame.method == FRAME_METHOD_DATA {
                        st.ws_acks_received.lock().unwrap().push(frame);
                        st.ws_ack_notify.notify_waiters();
                    }
                }
            }
        }
    }
}

async fn mock_create_message(
    State(st): State<Arc<MockFeishuServerState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    assert_eq!(
        q.get("receive_id_type").map(String::as_str),
        Some("open_id")
    );
    assert!(
        headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.starts_with("Bearer t-mock-token-"))
    );
    if st.fail_token_once.swap(false, Ordering::SeqCst) {
        return Json(json!({ "code": 99991663, "msg": "tenant token expired" }));
    }
    st.sent_messages.lock().unwrap().push(body);
    st.message_sent_notify.notify_waiters();
    Json(json!({
        "code": 0,
        "msg": "ok",
        "data": { "message_id": "om_server_created_1" }
    }))
}

async fn mock_reply_message(
    State(st): State<Arc<MockFeishuServerState>>,
    AxumPath(mid): AxumPath<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    st.replied_messages.lock().unwrap().push((mid, body));
    Json(json!({
        "code": 0,
        "msg": "ok",
        "data": { "message_id": "om_server_reply_1" }
    }))
}

async fn mock_patch_message(
    State(st): State<Arc<MockFeishuServerState>>,
    AxumPath(mid): AxumPath<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    st.patched_messages.lock().unwrap().push((mid, body));
    Json(json!({ "code": 0, "msg": "ok", "data": {} }))
}

async fn mock_create_reaction(
    State(st): State<Arc<MockFeishuServerState>>,
    AxumPath(mid): AxumPath<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    st.reactions.lock().unwrap().push((mid, body));
    Json(json!({
        "code": 0,
        "msg": "ok",
        "data": { "reaction_id": "react_1" }
    }))
}

async fn mock_download_resource(
    State(st): State<Arc<MockFeishuServerState>>,
    AxumPath((_mid, file_key)): AxumPath<(String, String)>,
) -> impl IntoResponse {
    if st.fail_token_once.swap(false, Ordering::SeqCst) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "code": 99991663, "msg": "tenant token expired" })),
        )
            .into_response();
    }
    if file_key == "oversized_key" {
        return (StatusCode::OK, vec![b'X'; 4096]).into_response();
    }
    (StatusCode::OK, b"mock-resource-bytes".to_vec()).into_response()
}

async fn mock_upload_image(
    State(st): State<Arc<MockFeishuServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let ct = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(ct.starts_with("multipart/form-data"));
    let body_str = String::from_utf8_lossy(&body);
    assert!(body_str.contains("name=\"image_type\""));
    assert!(body_str.contains("message"));
    assert!(body_str.contains("name=\"image\""));
    st.uploaded_images.lock().unwrap().push(body.to_vec());
    Json(json!({
        "code": 0,
        "msg": "ok",
        "data": { "image_key": "img_mock_uploaded_99" }
    }))
}

async fn mock_upload_file(
    State(st): State<Arc<MockFeishuServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let ct = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(ct.starts_with("multipart/form-data"));
    let body_str = String::from_utf8_lossy(&body);
    assert!(body_str.contains("name=\"file_type\""));
    assert!(body_str.contains("name=\"file_name\""));
    assert!(body_str.contains("report.txt"));
    st.uploaded_files.lock().unwrap().push(body.to_vec());
    Json(json!({
        "code": 0,
        "msg": "ok",
        "data": { "file_key": "file_mock_uploaded_88" }
    }))
}

async fn spawn_mock_feishu_server() -> (String, Arc<MockFeishuServerState>) {
    let state = MockFeishuServerState::new();
    let app = Router::new()
        .route(
            "/open-apis/auth/v3/tenant_access_token/internal",
            post(mock_tenant_token),
        )
        .route("/callback/ws/endpoint", post(mock_ws_endpoint))
        .route("/ws", get(mock_ws_upgrade))
        .route("/open-apis/im/v1/messages", post(mock_create_message))
        .route(
            "/open-apis/im/v1/messages/{message_id}/reply",
            post(mock_reply_message),
        )
        .route(
            "/open-apis/im/v1/messages/{message_id}",
            patch(mock_patch_message),
        )
        .route(
            "/open-apis/im/v1/messages/{message_id}/reactions",
            post(mock_create_reaction),
        )
        .route(
            "/open-apis/im/v1/messages/{message_id}/resources/{file_key}",
            get(mock_download_resource),
        )
        .route("/open-apis/im/v1/images", post(mock_upload_image))
        .route("/open-apis/im/v1/files", post(mock_upload_file))
        .with_state(Arc::clone(&state));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    *state.addr.lock().unwrap() = Some(addr);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), state)
}

#[tokio::test]
async fn live_mock_feishu_ws_protobuf_and_openapi_e2e() {
    let (base_url, srv) = spawn_mock_feishu_server().await;
    let config = FeishuConfig {
        app_id: "cli_mock123456".to_string(),
        app_secret: "sec_mock_secret".to_string(),
        open_id: "ou_owner123456".to_string(),
    };
    let opts = FeishuClientOptions {
        base_url: base_url.clone(),
        handshake_timeout: Duration::from_secs(5),
        ping_timeout: Duration::from_secs(5),
        http_timeout: Duration::from_secs(5),
        max_reconnect_delay: Some(Duration::from_millis(100)),
        enable_reconnect_jitter: false,
    };

    // 1. Direct OpenAPI HTTP endpoints + tenant token caching + auto-refresh on 99991663
    let api = FeishuOpenApiClient::new(config.clone(), &opts).unwrap();
    let mid = api
        .create_message(
            "ou_owner123456",
            "open_id",
            "text",
            r#"{"text":"hi"}"#,
            Some("u1"),
        )
        .await
        .unwrap();
    assert_eq!(mid.as_deref(), Some("om_server_created_1"));
    assert_eq!(srv.token_requests.load(Ordering::SeqCst), 1);

    // Second call uses cached token (no extra token request)
    let reply_id = api
        .reply_message("om_1", "text", r#"{"text":"reply"}"#, None)
        .await
        .unwrap();
    assert_eq!(reply_id.as_deref(), Some("om_server_reply_1"));
    assert_eq!(srv.token_requests.load(Ordering::SeqCst), 1);

    // Trigger invalid-token code once -> client invalidates cache, refreshes token, and succeeds
    srv.fail_token_once.store(true, Ordering::SeqCst);
    let mid2 = api
        .create_message(
            "ou_owner123456",
            "open_id",
            "text",
            r#"{"text":"retry"}"#,
            None,
        )
        .await
        .unwrap();
    assert_eq!(mid2.as_deref(), Some("om_server_created_1"));
    assert_eq!(srv.token_requests.load(Ordering::SeqCst), 2);

    api.patch_message("om_1", r#"{"schema":"2.0"}"#)
        .await
        .unwrap();
    assert_eq!(srv.patched_messages.lock().unwrap().len(), 1);

    let react_id = api.create_reaction("om_1", "THUMBSUP").await.unwrap();
    assert_eq!(react_id.as_deref(), Some("react_1"));

    // Trigger invalid-token code on download_message_resource -> single auto-refresh + retry succeeds
    srv.fail_token_once.store(true, Ordering::SeqCst);
    let downloaded = api
        .download_message_resource("om_1", "ok_key", "file", 1024)
        .await
        .unwrap();
    assert_eq!(downloaded, b"mock-resource-bytes");
    assert_eq!(srv.token_requests.load(Ordering::SeqCst), 3);

    let too_big = api
        .download_message_resource("om_1", "oversized_key", "file", 1024)
        .await
        .unwrap_err();
    assert_eq!(too_big.code, MangosteenErrorCode::PayloadTooLarge);

    let img_key = api
        .upload_image(vec![1, 2, 3, 4], "chart.png")
        .await
        .unwrap();
    assert_eq!(img_key.as_deref(), Some("img_mock_uploaded_99"));
    assert_eq!(srv.uploaded_images.lock().unwrap().len(), 1);

    let file_key = api
        .upload_file(b"report-data".to_vec(), "stream", "report.txt")
        .await
        .unwrap();
    assert_eq!(file_key.as_deref(), Some("file_mock_uploaded_88"));
    assert_eq!(srv.uploaded_files.lock().unwrap().len(), 1);

    // 2. Full Live WS + Protobuf Long Connection Channel
    let backend = Arc::new(MockBackend::new());
    let ready_count = Arc::new(AtomicUsize::new(0));
    let ready_notify = Arc::new(Notify::new());
    let ready_c = Arc::clone(&ready_count);
    let ready_n = Arc::clone(&ready_notify);

    let handle = start_feishu_channel_with_options(
        config.clone(),
        StartFeishuChannelDeps {
            general: sample_general_ws(),
            projects: Arc::new(Vec::new),
            default_workspace: None,
            list_models: None,
            backend: backend.clone(),
            store: Some(ChannelStore::in_memory()),
            build_task_url: None,
            progress_throttle_ms: Some(50),
            on_task_updated: Arc::new(|_| {}),
            on_focus_change: None,
        },
        FeishuConnectionCallbacks {
            on_ready: Some(Arc::new(move || {
                ready_c.fetch_add(1, Ordering::SeqCst);
                ready_n.notify_waiters();
            })),
            on_reconnecting: None,
            on_error: None,
        },
        opts.clone(),
    )
    .await
    .unwrap();

    // Wait for WS negotiation & connection
    tokio::time::timeout(Duration::from_secs(5), async {
        while ready_count.load(Ordering::SeqCst) == 0 {
            ready_notify.notified().await;
        }
    })
    .await
    .expect("ws should connect and fire on_ready");

    // Wait for client ping -> server pong cycle (PingInterval = 1s)
    tokio::time::timeout(Duration::from_secs(5), async {
        while srv.ws_pings_received.load(Ordering::SeqCst) == 0 {
            srv.ws_ping_notify.notified().await;
        }
    })
    .await
    .expect("client should send pbbp2 ping frame");

    // Push a 2-fragment `im.message.receive_v1` event (`/help`)
    let event_json = serde_json::to_vec(&json!({
        "header": { "event_type": "im.message.receive_v1", "event_id": "ev-help-1" },
        "event": {
            "sender": { "sender_type": "user", "sender_id": { "open_id": "ou_owner123456" } },
            "message": {
                "message_id": "om_in_help_1",
                "chat_type": "p2p",
                "message_type": "text",
                "content": "{\"text\":\"/help\"}"
            }
        }
    }))
    .unwrap();
    let mid_split = event_json.len() / 2;
    let push_tx = srv.ws_push_tx.lock().unwrap().clone().unwrap();
    let prev_sent_len = srv.sent_messages.lock().unwrap().len();
    for (seq, chunk) in [
        event_json[..mid_split].to_vec(),
        event_json[mid_split..].to_vec(),
    ]
    .into_iter()
    .enumerate()
    {
        push_tx
            .send(PbFrame {
                seq_id: 10 + seq as u64,
                log_id: 100,
                service: 777,
                method: FRAME_METHOD_DATA,
                headers: vec![
                    PbHeader::new(HEADER_TYPE, MSG_TYPE_EVENT),
                    PbHeader::new(HEADER_MESSAGE_ID, "frag-ev-1"),
                    PbHeader::new(HEADER_SUM, "2"),
                    PbHeader::new(HEADER_SEQ, seq.to_string()),
                ],
                payload_encoding: None,
                payload_type: None,
                payload: Some(chunk),
                log_id_new: None,
            })
            .unwrap();
    }

    // Verify immediate protobuf ACK frame with code=200 & type="event"
    tokio::time::timeout(Duration::from_secs(5), async {
        while srv.ws_acks_received.lock().unwrap().is_empty() {
            srv.ws_ack_notify.notified().await;
        }
    })
    .await
    .expect("client should send ACK for fragmented event");

    {
        let acks = srv.ws_acks_received.lock().unwrap();
        assert_eq!(acks[0].header(HEADER_TYPE), Some(MSG_TYPE_EVENT));
        assert!(acks[0].header(HEADER_BIZ_RT).is_some());
        let payload: WsAckPayload =
            serde_json::from_slice(acks[0].payload.as_deref().unwrap()).unwrap();
        assert_eq!(payload.code, 200);
    }

    // Verify controller processed `/help` and sent reply via OpenAPI
    tokio::time::timeout(Duration::from_secs(5), async {
        while srv.sent_messages.lock().unwrap().len() <= prev_sent_len {
            srv.message_sent_notify.notified().await;
        }
    })
    .await
    .expect("controller should send /help reply");
    let help_msg = srv.sent_messages.lock().unwrap().last().unwrap().clone();
    assert!(help_msg["content"].as_str().unwrap().contains("/new"));

    // Push a `type: "card"` `card.action.trigger` frame (testing native card callback + base64 ACK!)
    let card_event_bytes = serde_json::to_vec(&json!({
        "header": { "event_type": "card.action.trigger" },
        "event": {
            "operator": { "open_id": "ou_owner123456" },
            "context": { "open_message_id": "om_card_1" },
            "action": { "value": { "action": "refresh_tasks" } }
        }
    }))
    .unwrap();
    push_tx
        .send(PbFrame {
            seq_id: 20,
            log_id: 200,
            service: 777,
            method: FRAME_METHOD_DATA,
            headers: vec![
                PbHeader::new(HEADER_TYPE, MSG_TYPE_CARD),
                PbHeader::new(HEADER_MESSAGE_ID, "card-cb-1"),
                PbHeader::new(HEADER_SUM, "1"),
                PbHeader::new(HEADER_SEQ, "0"),
            ],
            payload_encoding: None,
            payload_type: None,
            payload: Some(card_event_bytes),
            log_id_new: None,
        })
        .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while srv.ws_acks_received.lock().unwrap().len() < 2 {
            srv.ws_ack_notify.notified().await;
        }
    })
    .await
    .expect("client should send ACK with card response for card frame");

    {
        let acks = srv.ws_acks_received.lock().unwrap();
        let card_ack = &acks[1];
        assert_eq!(card_ack.header(HEADER_TYPE), Some(MSG_TYPE_CARD));
        let ack_body: WsAckPayload =
            serde_json::from_slice(card_ack.payload.as_deref().unwrap()).unwrap();
        assert_eq!(ack_body.code, 200);
        let decoded = ack_body
            .decode_data_json()
            .expect("base64 decoded card callback response");
        assert_eq!(decoded["toast"]["content"], "任务列表已刷新");
        assert_eq!(decoded["card"]["type"], "raw");
        assert_eq!(decoded["card"]["data"]["schema"], "2.0");
    }

    handle.stop();

    // 3. Fatal auth error on endpoint negotiation fires `on_error` and does not retry infinitely
    srv.endpoint_fail_auth.store(true, Ordering::SeqCst);
    let err_count = Arc::new(AtomicUsize::new(0));
    let err_notify = Arc::new(Notify::new());
    let ec = Arc::clone(&err_count);
    let en = Arc::clone(&err_notify);
    let handle2 = start_feishu_channel_with_options(
        config,
        StartFeishuChannelDeps {
            general: sample_general_ws(),
            projects: Arc::new(Vec::new),
            default_workspace: None,
            list_models: None,
            backend,
            store: Some(ChannelStore::in_memory()),
            build_task_url: None,
            progress_throttle_ms: Some(50),
            on_task_updated: Arc::new(|_| {}),
            on_focus_change: None,
        },
        FeishuConnectionCallbacks {
            on_ready: None,
            on_reconnecting: None,
            on_error: Some(Arc::new(move || {
                ec.fetch_add(1, Ordering::SeqCst);
                en.notify_waiters();
            })),
        },
        opts,
    )
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(3), async {
        while err_count.load(Ordering::SeqCst) == 0 {
            err_notify.notified().await;
        }
    })
    .await
    .expect("fatal negotiation error should trigger on_error");
    handle2.stop();
}

// ---------------------------------------------------------------------------
// 3. Feishu Card Schema 2.0 Snapshots (all 13 card types)
// ---------------------------------------------------------------------------

#[test]
fn feishu_cards_schema_2_0_snapshots_for_all_13_card_types() {
    let el_buttons_item = make_pending_elicitation(json!({
        "elicitationId": "el-1",
        "runId": "run-1",
        "root": "/tmp/demo",
        "projectId": "proj-1",
        "taskId": "task-1",
        "action": "turn",
        "harness": "codex",
        "mode": "form",
        "message": "Proceed with staging?",
        "fields": [{
            "key": "env",
            "title": "Environment",
            "kind": "single_select",
            "required": true,
            "options": [
                { "value": "staging", "label": "Staging" },
                { "value": "prod", "label": "Prod" }
            ]
        }],
        "requestedAt": 1_700_000_000_000i64
    }));

    let el_form_item = make_pending_elicitation(json!({
        "elicitationId": "el-2",
        "runId": "run-1",
        "root": "/tmp/demo",
        "projectId": "proj-1",
        "taskId": "task-1",
        "action": "turn",
        "harness": "codex",
        "mode": "form",
        "message": "Fill parameters",
        "fields": [
            { "key": "host", "title": "Host", "kind": "text", "required": true },
            { "key": "port", "title": "Port", "kind": "number", "required": false, "minimum": 1, "maximum": 65535 }
        ],
        "requestedAt": 1_700_000_000_000i64
    }));

    let cards: Vec<(&str, ChannelCardPayload)> = vec![
        (
            "tasks",
            ChannelCardPayload::Tasks(TasksCardPayload {
                items: vec![TasksCardItem {
                    index: 1,
                    project_id: "proj-1".to_string(),
                    workspace_name: "Demo".to_string(),
                    task_id: "task-1".to_string(),
                    title: "Fix login".to_string(),
                    status: TaskDerivedStatus::Running,
                    mode: Some(TaskInteractionMode::Plan),
                    is_focus: true,
                    is_running: true,
                }],
            }),
        ),
        (
            "projects",
            ChannelCardPayload::Projects(ProjectsCardPayload {
                items: vec![ProjectsCardItem {
                    index: 1,
                    id: "proj-1".to_string(),
                    name: "Demo".to_string(),
                    is_general: false,
                    is_default: true,
                }],
                pending_project_id: None,
            }),
        ),
        (
            "models",
            ChannelCardPayload::Models(ModelsCardPayload {
                node_id: Some("local".to_string()),
                node_name: None,
                scope: Some(ModelSlotScope::Lead),
                current: Some(ModelTarget {
                    harness: HarnessId::Codex,
                    model: "gpt-5.4".to_string(),
                    reasoning_effort: Some(ReasoningEffort::High),
                }),
                lead_current: None,
                review_current: None,
                items: vec![ModelsCardItem {
                    index: 1,
                    harness: HarnessId::Codex,
                    harness_label: "Codex".to_string(),
                    model: "gpt-5.4".to_string(),
                    label: "GPT-5.4".to_string(),
                    supported_efforts: Some(vec![ReasoningEffort::Medium, ReasoningEffort::High]),
                    default_effort: Some(ReasoningEffort::Medium),
                    effort_locked: None,
                }],
            }),
        ),
        (
            "status",
            ChannelCardPayload::Status(StatusCardPayload {
                heading: Some("当前任务".to_string()),
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Fix login".to_string(),
                index: Some(1),
                status: TaskDerivedStatus::ReadyToDeliver,
                mode: Some(TaskInteractionMode::Auto),
                is_general: Some(false),
                has_plan: Some(true),
                is_running: false,
                queued_count: 0,
                pending_elicitations: 0,
                is_focus: true,
                model_label: Some("codex / gpt-5.4".to_string()),
                review_model_label: None,
                preview: Some("All tests passing.".to_string()),
                open_url: None,
            }),
        ),
        (
            "elicitation_buttons",
            ChannelCardPayload::Elicitation(ElicitationCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Confirm deploy".to_string(),
                index: Some(1),
                item: el_buttons_item,
                resolved_status: None,
                resolved_summary: None,
                open_url: None,
            }),
        ),
        (
            "elicitation_form",
            ChannelCardPayload::Elicitation(ElicitationCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Credentials".to_string(),
                index: Some(1),
                item: el_form_item,
                resolved_status: None,
                resolved_summary: None,
                open_url: None,
            }),
        ),
        (
            "attention",
            ChannelCardPayload::Attention(AttentionCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Fix login".to_string(),
                index: Some(1),
                kind: "review_block".to_string(),
                alert_title: "发现阻塞性审查问题".to_string(),
                body: Some("Missing CSRF check".to_string()),
                is_focus: true,
                is_general: Some(false),
                open_url: None,
            }),
        ),
        (
            "result",
            ChannelCardPayload::Result(ResultCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Fix login".to_string(),
                index: Some(1),
                status: ResultCardStatus::Succeeded,
                action: Some(ResultCardAction::Review),
                mode: Some(TaskInteractionMode::Auto),
                is_general: Some(false),
                has_changes: Some(true),
                review_verdict: Some(ReviewVerdict::Concern),
                review_findings_count: Some(2),
                model_label: Some("codex / gpt-5.4".to_string()),
                body: "Found 2 concerns.".to_string(),
                images: Some(vec![ResultCardImage {
                    image_key: "img_v3_1".to_string(),
                    caption: Some("diff.png".to_string()),
                }]),
                open_url: None,
            }),
        ),
        (
            "plan",
            ChannelCardPayload::Plan(PlanCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Architecture".to_string(),
                index: Some(1),
                heading: Some("方案已更新".to_string()),
                mode: TaskInteractionMode::Plan,
                is_general: Some(false),
                has_plan: true,
                model_label: Some("codex / gpt-5.4".to_string()),
                note: Some("Updated section 2".to_string()),
                body: "# Design\nDetails...".to_string(),
                outline: Some(vec!["Design".to_string()]),
                truncated: Some(true),
                total_chars: Some(6000),
                open_url: None,
            }),
        ),
        (
            "deliver",
            ChannelCardPayload::Deliver(DeliverCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Fix login".to_string(),
                index: Some(1),
                phase: DeliverCardPhase::Confirm,
                mode: DeliverCardMode::Merge,
                branch_mode: Some(TaskBranchMode::Spawn),
                branch: Some("mgs/task-1".to_string()),
                base_branch: Some("main".to_string()),
                target_branch: Some("main".to_string()),
                target_branch_checked_out_in: Some(DeliverTargetCheckedOutIn::Main),
                files_changed: 3,
                additions: 120,
                deletions: 15,
                behind_commits: Some(1),
                main_dirty: Some(false),
                main_dirty_files_count: None,
                target_worktree_dirty: Some(false),
                target_worktree_dirty_files_count: None,
                has_origin_remote: Some(true),
                remote_provider: Some(GitRemoteProvider::Github),
                remote_repo: Some("acme/demo".to_string()),
                checks_summary: Some("✓ 2/2 通过".to_string()),
                review_summary: Some("✓ 通过".to_string()),
                commit_message: "fix: login race".to_string(),
                commit_hash: None,
                suggested_by_ai: Some(true),
                existing_pr: Some(DeliverCardExistingPr {
                    number: 12,
                    url: "https://github.com/acme/demo/pull/12".to_string(),
                    state: "open".to_string(),
                    title: Some("fix: login race".to_string()),
                }),
                natural_intent_hint: Some("已识别交付意图".to_string()),
                escape_token: Some("esc-1".to_string()),
                submitting_title: None,
                status_message: None,
                can_push_after_merge: None,
                can_sync_pr: None,
                conflict_detected: None,
                main_dirty_detected: None,
                pr_url: None,
                open_url: None,
            }),
        ),
        (
            "progress",
            ChannelCardPayload::Progress(ProgressCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Fix login".to_string(),
                index: Some(1),
                kind: Some(ProgressCardKind::Run),
                phase: ProgressCardPhase::Running,
                mode: Some(TaskInteractionMode::Auto),
                stage_text: "正在编辑 src/auth.rs".to_string(),
                tool_count: Some(3),
                elapsed_sec: Some(12),
                note: None,
                model_label: Some("codex / gpt-5.4".to_string()),
                open_url: None,
            }),
        ),
        (
            "diff",
            ChannelCardPayload::Diff(DiffCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Fix login".to_string(),
                index: Some(1),
                branch: Some("mgs/task-1".to_string()),
                base_branch: Some("main".to_string()),
                files_changed: 1,
                additions: 10,
                deletions: 2,
                files: vec![DiffCardFileItem {
                    path: "src/auth.rs".to_string(),
                    status: "M".to_string(),
                    additions: 10,
                    deletions: 2,
                }],
                truncated_count: None,
                open_url: None,
            }),
        ),
        (
            "close_confirm",
            ChannelCardPayload::CloseConfirm(CloseConfirmCardPayload {
                project_id: "proj-1".to_string(),
                workspace_name: "Demo".to_string(),
                task_id: "task-1".to_string(),
                title: "Fix login".to_string(),
                index: Some(1),
                message: "存在未合并改动，确认关闭吗？".to_string(),
                resolved_summary: None,
                open_url: None,
            }),
        ),
        (
            "promote",
            ChannelCardPayload::Promote(PromoteCardPayload {
                source_project_id: GENERAL_WORKSPACE_ID.to_string(),
                source_task_id: "task-gen-1".to_string(),
                workspace_name: "通用会话".to_string(),
                title: "Draft RFC".to_string(),
                index: Some(1),
                phase: PromoteCardPhase::Select,
                close_source: true,
                source_close_note: None,
                carry_summary: Some(vec!["方案文档 plan.md".to_string()]),
                previous_promotions: None,
                projects: vec![PromoteCardProjectItem {
                    index: 1,
                    id: "proj-1".to_string(),
                    name: "Demo".to_string(),
                    online: true,
                }],
                target_project_id: None,
                target_project_name: None,
                target_task_id: None,
                target_task_title: None,
                target_has_plan: None,
                status_message: None,
                open_url: None,
            }),
        ),
    ];

    for (name, payload) in cards {
        let rendered = render_feishu_card(&payload);
        let json_val = serde_json::to_value(&rendered).expect("serialize FeishuCardJson");
        assert_eq!(json_val["schema"], "2.0", "card {name} must be Schema 2.0");
        assert!(
            json_val["header"]["title"]["content"].is_string(),
            "card {name} title"
        );
        assert!(
            json_val["body"]["elements"]
                .as_array()
                .is_some_and(|e| !e.is_empty()),
            "card {name} must have body elements"
        );
        let action_resp = build_card_action_http_response(&ChannelCardActionResult::with_card(
            CardToastType::Success,
            "ok",
            payload,
        ));
        assert_eq!(action_resp["card"]["type"], "raw");
        assert_eq!(action_resp["card"]["data"]["schema"], "2.0");
    }
}

// ---------------------------------------------------------------------------
// 4. Router, Formatter, Rich Blocks, Natural Delivery & Elicitation Parsing
// ---------------------------------------------------------------------------

#[test]
fn router_and_formatter_parity() {
    assert_eq!(parse_channel_text("/help"), ChannelIntent::Help);
    assert_eq!(
        parse_channel_text("/new Demo fix bug"),
        ChannelIntent::New {
            target: Some("Demo".to_string()),
            text: "Demo fix bug".to_string(),
        }
    );
    assert_eq!(parse_channel_text("/tasks"), ChannelIntent::Tasks);
    assert_eq!(
        parse_channel_text("/use 2"),
        ChannelIntent::Use {
            target: "2".to_string()
        }
    );
    assert_eq!(parse_channel_text("/where"), ChannelIntent::Where);
    assert_eq!(parse_channel_text("/end"), ChannelIntent::End);
    assert_eq!(
        parse_channel_text("/model review gpt-5.4 high"),
        ChannelIntent::Model {
            scope: ModelSlotScope::Review,
            target: Some("gpt-5.4 high".to_string())
        }
    );
    assert_eq!(
        parse_channel_text("/review 检查权限"),
        ChannelIntent::AgentSlash {
            command: CoreAgentSlashCommand::Review,
            text: "/review 检查权限".to_string()
        }
    );
    assert_eq!(
        parse_channel_text("/plan 设计登录方案"),
        ChannelIntent::Plan {
            subcommand: PlanSubcommand::Prompt,
            args: "设计登录方案".to_string(),
            raw_text: "/plan 设计登录方案".to_string(),
        }
    );
    assert_eq!(
        parse_channel_text("/go"),
        ChannelIntent::Go {
            text: String::new()
        }
    );
    assert_eq!(
        parse_channel_text("/pr"),
        ChannelIntent::Deliver {
            target: None,
            mode: DeliverIntentMode::Pr
        }
    );
    assert_eq!(
        parse_channel_text("/deliver"),
        ChannelIntent::Deliver {
            target: None,
            mode: DeliverIntentMode::Merge
        }
    );
    assert_eq!(
        parse_channel_text("/promote Demo 开始干活"),
        ChannelIntent::Promote {
            target: Some("Demo".to_string()),
            prompt: "开始干活".to_string(),
        }
    );
    assert_eq!(
        parse_channel_text("/deploy-check prod"),
        ChannelIntent::UnknownCommand {
            command: "deploy-check".to_string(),
            args: "prod".to_string(),
            raw_text: "/deploy-check prod".to_string(),
        }
    );

    // Rich fence degradation (HTML / SVG / Mermaid) + file:// sanitization
    let raw_md = "See [file](file:///tmp/wt/src/main.rs#L10) and:\n```html\n<div class=\"card\"><h3>KPI</h3><p>99.5%</p></div>\n```\n```rust\nfn ok() {}\n```";
    let degraded = degrade_rich_fences_for_feishu(raw_md);
    assert!(degraded.contains("KPI"));
    assert!(degraded.contains("99.5%"));
    assert!(degraded.contains("```rust\nfn ok() {}\n```"));

    let sanitized = sanitize_markdown_for_feishu(raw_md, Some("/tmp/wt"));
    assert!(!sanitized.contains("file:///tmp/wt"));
    assert!(sanitized.contains("src/main.rs"));
    assert_eq!(
        strip_local_path_prefix("/tmp/wt/src/lib.rs", Some("/tmp/wt")),
        "src/lib.rs"
    );

    // Tool progress formatting
    let prog = format_tool_progress_label(
        ToolProgressInput {
            tool_name: Some("edit_file"),
            category: Some("edit"),
            summary: Some("edit /tmp/wt/src/app.rs"),
            files_touched: Some(&["/tmp/wt/src/app.rs".to_string()]),
        },
        Some("/tmp/wt"),
    );
    assert!(!prog.silent);
    assert!(prog.label.contains("src/app.rs"));

    // Markdown outline & chunk splitting
    let outline = extract_markdown_outline("# Title\n## Step 1\n### Sub\nText", 5);
    assert_eq!(outline.len(), 3);
    let chunks = split_markdown_chunks(&"a\n".repeat(100), 50);
    assert!(chunks.len() >= 4);

    // Natural delivery intent detection & guardrails
    assert_eq!(
        detect_natural_delivery_intent("帮我合并到main"),
        Some(DeliverIntentMode::Merge)
    );
    assert_eq!(
        detect_natural_delivery_intent("帮我提个 PR"),
        Some(DeliverIntentMode::Pr)
    );
    assert_eq!(detect_natural_delivery_intent("要不要合并到main？"), None);
    assert_eq!(detect_natural_delivery_intent("先不要合并主干"), None);

    // Elicitation text & form parsing
    let fields = vec![make_elicitation_field(json!({
        "key": "confirm",
        "title": "Confirm",
        "kind": "boolean",
        "required": true
    }))];
    let ans = parse_elicitation_answer(&fields, "同意").expect("boolean yes");
    assert_eq!(ans.action, ElicitationAction::Accept);
    assert_eq!(
        ans.content.as_ref().unwrap().get("confirm"),
        Some(&ElicitationValue::Bool(true))
    );
    let cancel_ans = parse_elicitation_answer(&fields, "取消").expect("cancel");
    assert_eq!(cancel_ans.action, ElicitationAction::Cancel);

    let mut form_vals = Map::new();
    form_vals.insert("f_0".to_string(), Value::String("true".to_string()));
    let form_ans = parse_elicitation_form_values(&fields, &form_vals).expect("form bool");
    assert_eq!(form_ans.action, ElicitationAction::Accept);

    let el_item = make_pending_elicitation(json!({
        "elicitationId": "e1",
        "runId": "r1",
        "root": "/tmp/demo",
        "taskId": "t1",
        "action": "turn",
        "harness": "codex",
        "mode": "form",
        "message": "Confirm action?",
        "fields": [{ "key": "confirm", "title": "Confirm", "kind": "boolean", "required": true }],
        "requestedAt": 0
    }));
    assert!(format_elicitation(&el_item).contains("Confirm action?"));
}

// ---------------------------------------------------------------------------
// 5. Channel Store `0o600` Persistence, Dedup & Overrides
// ---------------------------------------------------------------------------

#[test]
fn channel_store_persistence_permissions_and_overrides() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("channels").join("feishu.json");
    let store = ChannelStore::from_path(&path);

    assert!(store.mark_seen("ev-1", Some(1_000)));
    assert!(!store.mark_seen("ev-1", Some(2_000)));
    assert!(store.mark_seen("ev-2", Some(3_000)));

    let task_ref = TaskRef {
        root: "/tmp/proj".to_string(),
        task_id: "task-1".to_string(),
        node_id: None,
    };
    store.set_focus(Some(&task_ref), Some(5_000), Some(Some("My Task")));
    store.record_message(
        "om_1",
        MessageRef {
            root: "/tmp/proj".to_string(),
            task_id: "task-1".to_string(),
            node_id: None,
            kind: OutboundKind::Result,
            run_id: Some("run-1".to_string()),
            elicitation_id: None,
        },
    );
    let target = ModelTarget {
        harness: HarnessId::Codex,
        model: "gpt-5.4".to_string(),
        reasoning_effort: Some(ReasoningEffort::High),
    };
    store.set_runner_override(Some(&target), Some("local"));
    store.set_review_override(Some(&target), Some("node-gpu"));
    store.save();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "feishu.json must have 0o600 permissions");
    }

    let reloaded = ChannelStore::from_path(&path);
    let snap = reloaded.state_snapshot();
    assert_eq!(snap.focus, Some(task_ref.clone()));
    assert_eq!(snap.focus_title.as_deref(), Some("My Task"));
    assert!(reloaded.is_tracked(&task_ref));
    assert_eq!(reloaded.lookup_message("om_1").unwrap().task_id, "task-1");
    assert_eq!(
        reloaded.get_runner_override(Some("local")),
        Some(target.clone())
    );
    assert_eq!(reloaded.get_review_override(Some("node-gpu")), Some(target));

    let parsed_corrupt = parse_channel_state(&json!({ "version": 999 }));
    assert!(parsed_corrupt.focus.is_none());
}

// ---------------------------------------------------------------------------
// 6. Feishu Inbound Event Parsers (text, image, file, post, menu, card)
// ---------------------------------------------------------------------------

#[test]
fn feishu_inbound_event_parsers_parity() {
    let owner = "ou_owner_1";

    let foreign = json!({
        "event": {
            "sender": { "sender_type": "user", "sender_id": { "open_id": "ou_other" } },
            "message": { "message_id": "m1", "chat_type": "p2p", "message_type": "text", "content": "{\"text\":\"hi\"}" }
        }
    });
    assert!(to_inbound_message(&foreign, owner).is_none());

    let post = json!({
        "event": {
            "sender": { "sender_type": "user", "sender_id": { "open_id": owner } },
            "message": {
                "message_id": "m_post",
                "chat_type": "p2p",
                "message_type": "post",
                "parent_id": "om_parent",
                "content": serde_json::to_string(&json!({
                    "zh_cn": {
                        "title": "Bug Report",
                        "content": [[
                            { "tag": "text", "text": "See " },
                            { "tag": "a", "text": "link", "href": "https://example.com" },
                            { "tag": "img", "image_key": "img_abc" }
                        ]]
                    }
                })).unwrap()
            }
        }
    });
    let parsed_post = to_inbound_message(&post, owner).expect("post parsed");
    assert_eq!(parsed_post.parent_id.as_deref(), Some("om_parent"));
    assert!(parsed_post.text.contains("Bug Report"));
    assert!(parsed_post.text.contains("link (https://example.com)"));
    assert_eq!(parsed_post.resources.as_ref().unwrap()[0].key, "img_abc");

    let menu = json!({
        "event": {
            "operator": { "operator_id": { "open_id": owner } },
            "event_key": "tasks",
            "event_id": "ev_menu_1"
        }
    });
    let parsed_menu = to_menu_inbound_message(&menu, owner).expect("menu parsed");
    assert_eq!(parsed_menu.message_id, "menu:ev_menu_1");
    assert_eq!(parsed_menu.text, "/tasks");

    let card_ev = json!({
        "event": {
            "operator": { "open_id": owner },
            "context": { "open_message_id": "om_card_99" },
            "action": {
                "value": { "action": "deliver_merge", "taskId": "task-1" },
                "form_value": { "commitMessage": "feat: ship" }
            }
        }
    });
    assert!(extract_card_action_value(&card_ev, "ou_other").is_none());
    let val = extract_card_action_value(&card_ev, owner).expect("card value");
    assert_eq!(val["action"], "deliver_merge");
    let ctx = extract_card_action_context(&card_ev);
    assert_eq!(ctx.message_id.as_deref(), Some("om_card_99"));
    assert_eq!(
        ctx.form_value.unwrap()["commitMessage"],
        Value::String("feat: ship".to_string())
    );
}

// ---------------------------------------------------------------------------
// 7. Full Mock-Backend ChannelController Flows
// ---------------------------------------------------------------------------

#[tokio::test]
async fn controller_full_workflow_commands_cards_progress_and_elicitations() {
    let backend = Arc::new(MockBackend::new());
    let transport = Arc::new(RecordingTransport::new());
    let store = ChannelStore::in_memory();

    let general = sample_general_ws();
    let proj_demo = sample_project_ws("proj-demo", "Demo", "/tmp/demo");
    let mut proj_offline = sample_project_ws("proj-off", "RemoteBox", "/tmp/remote");
    proj_offline.node_id = Some("node-1".to_string());
    proj_offline.node_name = Some("GPU Box".to_string());
    proj_offline.online = Some(false);

    backend.state.lock().unwrap().skills.push(DiscoveredSkill {
        name: "release-notes".to_string(),
        description: "Generate release notes".to_string(),
        source: SkillSource::Project,
        path: "/tmp/demo/.agents/skills/release-notes/SKILL.md".to_string(),
    });

    let projects_list = vec![proj_demo.clone(), proj_offline.clone()];
    let controller = ChannelController::new(ChannelControllerDeps {
        general: general.clone(),
        projects: Arc::new(move || projects_list.clone()),
        default_workspace: None,
        list_models: Some(Arc::new(|| {
            vec![ChannelModelOption {
                harness: HarnessId::Codex,
                harness_label: "Codex".to_string(),
                model: "gpt-5.4".to_string(),
                label: "GPT-5.4".to_string(),
                supported_efforts: Some(vec![ReasoningEffort::Medium, ReasoningEffort::High]),
                default_effort: Some(ReasoningEffort::Medium),
                effort_locked: None,
            }]
        })),
        backend: backend.clone(),
        store: store.clone(),
        transport: transport.clone(),
        build_task_url: Some(Arc::new(|pid, tid| {
            Some(format!("https://mgs.test/?project={pid}&task={tid}"))
        })),
        progress_throttle_ms: Some(10),
        on_task_updated: Arc::new(|_| {}),
        on_focus_change: None,
    });

    // 1. `/new Demo Build feature X` creates task in Demo project & focuses it
    controller
        .accept(InboundMessage {
            message_id: "m1".to_string(),
            text: "/new Demo Build feature X".to_string(),
            resources: None,
            parent_id: None,
            root_id: None,
        })
        .await;
    let focused_ref = store.state_snapshot().focus.expect("focus set after /new");
    assert_eq!(focused_ref.root, "/tmp/demo");
    let task_id = focused_ref.task_id.clone();

    // 2. Duplicate message_id is deduplicated
    let dispatches_before = backend.state.lock().unwrap().dispatched_turns.len();
    controller
        .accept(InboundMessage {
            message_id: "m1".to_string(),
            text: "/new Demo Build feature X".to_string(),
            resources: None,
            parent_id: None,
            root_id: None,
        })
        .await;
    assert_eq!(
        backend.state.lock().unwrap().dispatched_turns.len(),
        dispatches_before
    );

    // 3. Natural delivery guardrail intercepts "帮我合并到main" -> sends DeliverCard with escape token!
    controller
        .accept(InboundMessage {
            message_id: "m2".to_string(),
            text: "帮我合并到main".to_string(),
            resources: None,
            parent_id: None,
            root_id: None,
        })
        .await;
    let sent = transport.sent_messages();
    let deliver_card = sent
        .iter()
        .rev()
        .find_map(|(_, msg)| match msg.card.as_ref() {
            Some(ChannelCardPayload::Deliver(d)) => Some(d.clone()),
            _ => None,
        })
        .expect("natural delivery guardrail must send DeliverCard");
    let escape_token = deliver_card
        .escape_token
        .expect("deliver card should have escape token");

    // 4. Clicking `deliver_escape_chat` dispatches original text as normal chat
    let mut esc_val = Map::new();
    esc_val.insert("action".to_string(), json!("deliver_escape_chat"));
    esc_val.insert("token".to_string(), json!(escape_token));
    let esc_res = controller
        .handle_card_action(&esc_val, ChannelCardActionContext::default())
        .await;
    assert_eq!(esc_res.toast.content, "已作为普通对话发送给 AI");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        backend
            .state
            .lock()
            .unwrap()
            .dispatched_turns
            .iter()
            .any(|(tid, inp)| tid == &task_id && inp.text == "帮我合并到main")
    );

    // 5. Custom skill command `/release-notes v2.0`
    controller
        .accept(InboundMessage {
            message_id: "m3".to_string(),
            text: "/release-notes v2.0".to_string(),
            resources: None,
            parent_id: None,
            root_id: None,
        })
        .await;
    assert!(
        backend
            .state
            .lock()
            .unwrap()
            .dispatched_turns
            .iter()
            .any(|(_, inp)| inp.skill_name.as_deref() == Some("release-notes"))
    );

    // 6. Card actions: select_model, select_effort
    let mut sel_model = Map::new();
    sel_model.insert("action".to_string(), json!("select_model"));
    sel_model.insert("harness".to_string(), json!("codex"));
    sel_model.insert("model".to_string(), json!("gpt-5.4"));
    let m_res = controller
        .handle_card_action(&sel_model, ChannelCardActionContext::default())
        .await;
    assert_eq!(m_res.toast.toast_type, CardToastType::Success);
    assert_eq!(
        store.get_runner_override(Some("local")).unwrap().model,
        "gpt-5.4"
    );

    let mut sel_eff = Map::new();
    sel_eff.insert("action".to_string(), json!("select_effort"));
    sel_eff.insert("effort".to_string(), json!("high"));
    let e_res = controller
        .handle_card_action(&sel_eff, ChannelCardActionContext::default())
        .await;
    assert_eq!(e_res.toast.toast_type, CardToastType::Success);
    assert_eq!(
        store
            .get_runner_override(Some("local"))
            .unwrap()
            .reasoning_effort,
        Some(ReasoningEffort::High)
    );

    // 7. Elicitation push + card button resolution
    backend.add_elicitation(make_pending_elicitation(json!({
        "elicitationId": "el-card-1",
        "runId": "run-mock-1",
        "root": "/tmp/demo",
        "projectId": "proj-demo",
        "taskId": task_id,
        "action": "turn",
        "harness": "codex",
        "mode": "form",
        "message": "Approve migration?",
        "fields": [{ "key": "ok", "title": "Approve", "kind": "boolean", "required": true }],
        "requestedAt": 1_700_000_000_000i64
    })));
    let mut ans_val = Map::new();
    ans_val.insert("action".to_string(), json!("answer_elicitation"));
    ans_val.insert("elicitationId".to_string(), json!("el-card-1"));
    ans_val.insert("runId".to_string(), json!("run-mock-1"));
    ans_val.insert("taskId".to_string(), json!(task_id));
    ans_val.insert("projectId".to_string(), json!("proj-demo"));
    ans_val.insert("fieldKey".to_string(), json!("ok"));
    ans_val.insert("value".to_string(), json!("true"));
    ans_val.insert("valueType".to_string(), json!("boolean"));
    let ans_res = controller
        .handle_card_action(&ans_val, ChannelCardActionContext::default())
        .await;
    assert_eq!(ans_res.toast.toast_type, CardToastType::Success);
    assert_eq!(backend.state.lock().unwrap().resolved_elicitations.len(), 1);

    // 8. Progress card patching + `run.ended` result card with uploaded image
    {
        let mut st = backend.state.lock().unwrap();
        let key = format!("/tmp/demo::{task_id}");
        let task = st.tasks.get_mut(&key).unwrap();
        let asst_msg: TaskMessage = serde_json::from_value(json!({
            "id": "msg-asst-1",
            "role": "assistant",
            "text": "Implemented feature X!",
            "at": 1_700_000_000_500i64,
            "runId": "run-mock-1",
            "attachments": [{
                "id": "att-img-1",
                "name": "preview.png",
                "mimeType": "image/png",
                "size": 8,
                "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
                "addedAt": 1_700_000_000_500i64,
                "source": "assistant",
                "caption": "Preview"
            }]
        }))
        .expect("valid TaskMessage");
        task.messages.push(asst_msg);
        st.attachments
            .insert("att-img-1".to_string(), vec![1, 2, 3, 4, 5, 6, 7, 8]);
    }
    backend.emit(json!({
        "type": "run.delta",
        "root": "/tmp/demo",
        "taskId": task_id,
        "kind": "text",
        "text": "Generating..."
    }));
    tokio::time::sleep(Duration::from_millis(40)).await;
    let run_rec: AgentRunRecord = serde_json::from_value(json!({
        "id": "run-mock-1",
        "taskId": task_id,
        "action": "turn",
        "harness": "codex",
        "model": "gpt-5.4",
        "status": "succeeded",
        "startedAt": 1_700_000_000_000i64,
        "endedAt": 1_700_000_001_000i64,
        "durationMs": 1000,
        "logPath": "/tmp/run-mock-1.log",
        "exitCode": 0,
        "codeChanged": true
    }))
    .expect("valid AgentRunRecord");
    backend.emit(json!({
        "type": "run.ended",
        "root": "/tmp/demo",
        "taskId": task_id,
        "run": run_rec
    }));
    tokio::time::sleep(Duration::from_millis(80)).await;
    let sent_after_run = transport.sent_messages();
    let result_card = sent_after_run
        .iter()
        .rev()
        .find_map(|(_, m)| match m.card.as_ref() {
            Some(ChannelCardPayload::Result(r)) => Some(r.clone()),
            _ => None,
        })
        .expect("run.ended must push ResultCard");
    assert_eq!(result_card.status, ResultCardStatus::Succeeded);
    assert_eq!(
        result_card.images.as_ref().unwrap()[0].image_key,
        "img_v3_uploaded_1"
    );

    // 9. `deliver_merge` card action patches card in-place to succeeded and clears focus
    let mut merge_val = Map::new();
    merge_val.insert("action".to_string(), json!("deliver_merge"));
    merge_val.insert("taskId".to_string(), json!(task_id));
    merge_val.insert("projectId".to_string(), json!("proj-demo"));
    merge_val.insert("push".to_string(), json!("false"));
    let mut form_val = Map::new();
    form_val.insert("commitMessage".to_string(), json!("feat: feature X"));
    let merge_res = controller
        .handle_card_action(
            &merge_val,
            ChannelCardActionContext {
                form_value: Some(form_val),
                message_id: Some("om_deliver_card_1".to_string()),
            },
        )
        .await;
    assert_eq!(merge_res.toast.content, "正在合入目标分支…");
    tokio::time::sleep(Duration::from_millis(80)).await;
    let patched = transport.patched_messages();
    assert!(patched.iter().any(|(mid, msg)| {
        mid == "om_deliver_card_1"
            && matches!(
                msg.card.as_ref(),
                Some(ChannelCardPayload::Deliver(d)) if d.phase == DeliverCardPhase::Succeeded
            )
    }));
    assert!(store.state_snapshot().focus.is_none());

    // 10. Offline project card action returns warning without mutating pending project
    let mut pick_off = Map::new();
    pick_off.insert("action".to_string(), json!("pick_project"));
    pick_off.insert("projectId".to_string(), json!("proj-off"));
    let off_res = controller
        .handle_card_action(&pick_off, ChannelCardActionContext::default())
        .await;
    assert_eq!(off_res.toast.toast_type, CardToastType::Warning);
    assert!(off_res.toast.content.contains("离线"));

    // 11. Attention alert push: suppressed for tracked review_block (already covered by ResultCard),
    // pushed for untracked desktop-initiated task or ready_to_deliver alert.
    backend.insert_task(
        "/tmp/demo",
        make_task_state("task-att00001", "Desktop Task", true),
    );
    controller
        .notify_attention_async(ChannelAttentionEvent {
            root: "/tmp/demo".to_string(),
            task_id: "task-att00001".to_string(),
            node_id: None,
            kind: "review_block".to_string(),
            title: "阻塞项".to_string(),
            body: Some("请修复安全问题".to_string()),
            at: Some(1_700_000_002_000),
        })
        .await;
    assert!(
        transport
            .sent_messages()
            .iter()
            .any(|(_, m)| { matches!(m.card.as_ref(), Some(ChannelCardPayload::Attention(_))) })
    );

    // 12. General workspace promote card action
    backend.insert_task(
        "/tmp/general",
        make_task_state("task-gen00001", "RFC Draft", false),
    );
    backend.set_plan("/tmp/general", "task-gen00001", "# RFC Plan");
    let mut prom_val = Map::new();
    prom_val.insert("action".to_string(), json!("promote_to_project"));
    prom_val.insert("taskId".to_string(), json!("task-gen00001"));
    prom_val.insert("projectId".to_string(), json!(GENERAL_WORKSPACE_ID));
    prom_val.insert("targetProjectId".to_string(), json!("proj-demo"));
    let prom_res = controller
        .handle_card_action(
            &prom_val,
            ChannelCardActionContext {
                form_value: None,
                message_id: Some("om_promote_1".to_string()),
            },
        )
        .await;
    assert_eq!(prom_res.toast.toast_type, CardToastType::Info);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        store.state_snapshot().focus.as_ref().unwrap().task_id,
        "task-202612309001"
    );

    controller.stop();
}

// ---------------------------------------------------------------------------
// 8. FeishuChannelManager Lifecycle & Security Parity
// ---------------------------------------------------------------------------

struct FakeManagedChannel {
    stopped: AtomicBool,
    sent_texts: StdMutex<Vec<String>>,
    fail_send: AtomicBool,
}

impl FakeManagedChannel {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            stopped: AtomicBool::new(false),
            sent_texts: StdMutex::new(Vec::new()),
            fail_send: AtomicBool::new(false),
        })
    }
}

impl ManagedFeishuChannel for FakeManagedChannel {
    fn send_text<'a>(&'a self, text: &'a str) -> BoxFuture<'a, Result<(), FeishuSendError>> {
        let owned = text.to_string();
        Box::pin(async move {
            if self.fail_send.load(Ordering::SeqCst) {
                return Err(FeishuSendError::new(Some(99991), Some("bad".to_string())));
            }
            self.sent_texts.lock().unwrap().push(owned);
            Ok(())
        })
    }

    fn notify_attention(&self, _event: ChannelAttentionEvent) {}

    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn feishu_channel_manager_lifecycle_secrets_hot_update_and_env_precedence() {
    let hub_dir = TempDir::new().unwrap();
    let backend = Arc::new(MockBackend::new());
    let proj_demo = sample_project_ws("proj-demo", "Demo", "/tmp/demo");

    let start_calls = Arc::new(AtomicUsize::new(0));
    let saved_callbacks: Arc<StdMutex<Vec<FeishuConnectionCallbacks>>> =
        Arc::new(StdMutex::new(Vec::new()));
    let created_handles: Arc<StdMutex<Vec<Arc<FakeManagedChannel>>>> =
        Arc::new(StdMutex::new(Vec::new()));

    let sc = Arc::clone(&start_calls);
    let cbs = Arc::clone(&saved_callbacks);
    let chs = Arc::clone(&created_handles);

    let env_mode: Arc<StdMutex<FeishuEnvConfig>> = Arc::new(StdMutex::new(FeishuEnvConfig::None));
    let env_reader_ref = Arc::clone(&env_mode);

    let store = ChannelStore::from_path(hub_dir.path().join("channels").join("feishu.json"));
    let mgr = FeishuChannelManager::new(FeishuChannelManagerOptions {
        channel: FeishuManagerChannelDeps {
            general: sample_general_ws(),
            projects: Arc::new(move || vec![proj_demo.clone()]),
            backend,
            list_models: None,
            harnesses_snapshot: None,
            progress_throttle_ms: None,
            on_task_updated: Arc::new(|_| {}),
        },
        on_status_change: Arc::new(|| {}),
        hub_dir: Some(hub_dir.path().to_path_buf()),
        start_channel: Some(Arc::new(move |_cfg, _deps, callbacks| {
            sc.fetch_add(1, Ordering::SeqCst);
            let h = FakeManagedChannel::new();
            chs.lock().unwrap().push(Arc::clone(&h));
            cbs.lock().unwrap().push(callbacks);
            Box::pin(async move { Ok(h as Arc<dyn ManagedFeishuChannel>) })
        })),
        store: Some(store.clone()),
        read_env: Some(Arc::new(move || env_reader_ref.lock().unwrap().clone())),
    });

    mgr.start().await;
    assert_eq!(mgr.get_settings().state, FeishuConnectionState::Disabled);

    let err = mgr
        .update(FeishuSettingsUpdate {
            enabled: Some(true),
            app_id: Some("bad_id".to_string()),
            open_id: Some("ou_valid123456".to_string()),
            app_secret: Some("supersecret".to_string()),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::InvalidInput);
    assert!(read_feishu_secret_in_hub(hub_dir.path()).is_none());

    let view = mgr
        .update(FeishuSettingsUpdate {
            enabled: Some(true),
            app_id: Some("cli_valid123456".to_string()),
            open_id: Some("ou_valid123456".to_string()),
            app_secret: Some("supersecret".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(view.source, FeishuConfigSource::Settings);
    assert!(view.enabled);
    assert!(view.secret_set);
    assert_eq!(view.state, FeishuConnectionState::Connecting);
    assert_eq!(start_calls.load(Ordering::SeqCst), 1);

    assert_eq!(
        read_feishu_secret_in_hub(hub_dir.path()).as_deref(),
        Some("supersecret")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let secret_file = feishu_secret_path_in_hub(hub_dir.path());
        let mode = std::fs::metadata(&secret_file)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "feishu_app_secret must be 0o600");
    }
    let hub_json_text = std::fs::read_to_string(hub_dir.path().join("hub.json")).unwrap();
    assert!(!hub_json_text.contains("supersecret"));

    saved_callbacks.lock().unwrap()[0]
        .on_ready
        .as_ref()
        .unwrap()();
    assert_eq!(mgr.get_settings().state, FeishuConnectionState::Connected);

    // Hot-updating `defaultProjectId` does NOT reconnect the bot!
    let view2 = mgr
        .update(FeishuSettingsUpdate {
            default_project_id: Some("proj-demo".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(view2.default_project_id, "proj-demo");
    assert_eq!(start_calls.load(Ordering::SeqCst), 1);

    mgr.send_test().await.unwrap();
    assert_eq!(
        created_handles.lock().unwrap()[0]
            .sent_texts
            .lock()
            .unwrap()
            .len(),
        1
    );

    // Changing appSecret triggers generation-2 reload; stale gen-1 on_error is ignored!
    mgr.update(FeishuSettingsUpdate {
        app_secret: Some("newsecret2".to_string()),
        ..Default::default()
    })
    .await
    .unwrap();
    assert_eq!(start_calls.load(Ordering::SeqCst), 2);
    assert!(
        created_handles.lock().unwrap()[0]
            .stopped
            .load(Ordering::SeqCst)
    );
    saved_callbacks.lock().unwrap()[1]
        .on_ready
        .as_ref()
        .unwrap()();
    assert_eq!(mgr.get_settings().state, FeishuConnectionState::Connected);
    saved_callbacks.lock().unwrap()[0]
        .on_error
        .as_ref()
        .unwrap()();
    assert_eq!(mgr.get_settings().state, FeishuConnectionState::Connected);

    // `clear_focus` conflict check
    let focus_ref = TaskRef {
        root: "/tmp/demo".to_string(),
        task_id: "task-focused-1".to_string(),
        node_id: None,
    };
    store.set_focus(Some(&focus_ref), Some(1_000), Some(Some("Focused")));
    let conflict = mgr.clear_focus(Some("task-other")).unwrap_err();
    assert_eq!(conflict.code, MangosteenErrorCode::Conflict);
    mgr.clear_focus(Some("task-focused-1")).unwrap();
    assert!(store.state_snapshot().focus.is_none());

    // Environment precedence & fail-closed on invalid env
    *env_mode.lock().unwrap() = FeishuEnvConfig::Invalid {
        error: "invalid env".to_string(),
    };
    mgr.start().await;
    let env_view = mgr.get_settings();
    assert_eq!(env_view.source, FeishuConfigSource::Env);
    assert_eq!(env_view.state, FeishuConnectionState::Failed);
    let update_err = mgr
        .update(FeishuSettingsUpdate {
            enabled: Some(false),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(update_err.code, MangosteenErrorCode::Conflict);

    mgr.stop();
}
