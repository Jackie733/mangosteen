//! Concrete `ChannelWorkspaceBackend` adapter and `FeishuChannelManager` wiring for `mgs-server`.
//!
//! Mirrors `src/hub/channels/workspace_backend.ts` and the Feishu initialization block in
//! `src/server/index.ts`, binding `mgs_hub::channels::FeishuChannelManager` to `HubExecutor`,
//! `NodeTunnelServer`, `PreviewManager`, `TerminalManager`, `RuntimeEventBus`, and the Hub
//! project registry.

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_core::attachments::{discard_staged_attachments_in_hub, stage_upload_in_hub};
use mgs_core::engine::{
    CleanupTaskWorktreeOptions, CommitTaskAttachedBranchOptions, CreateTaskInput,
    CreateTaskPrOptions, CreateTaskWorktreeInput, CreateTaskWorktreeOptions, GetTaskDiffOptions,
    ListTasksOptions, ListTasksScope, MergeTaskToMainOptions, PushTaskDeliveryOptions,
    SyncTaskPrStatusOptions, TaskDiffResponse, cleanup_task_worktree, close_task,
    commit_task_attached_branch, create_task, create_task_pr, create_task_worktree,
    discover_project_skills, get_task_diff, list_tasks, merge_task_to_main,
    push_task_delivery_to_remote, read_task_plan_markdown, read_task_state_or_null,
    serve_task_attachment, sync_task_pr_status, sync_task_worktree_with_main, update_task_meta,
};
use mgs_core::github::GitHubCommandDeps;
use mgs_core::task_engine::{
    UpdateTaskMetaOptions, UpdateTaskMetaPatch, claim_task_attachments_in_hub,
};
use mgs_hub::channels::{
    BackendListScope, BoxFuture, ChannelAttentionEvent, ChannelCloseTaskResult,
    ChannelDispatchResult, ChannelEventListener, ChannelEventUnsubscribe, ChannelModelOption,
    ChannelPromoteTaskResult, ChannelWorkspace, ChannelWorkspaceBackend, CloseTaskBackendOptions,
    CommitBranchBackendOptions, CommitBranchBackendResult, CreatePrBackendOptions,
    CreatePrBackendResult, CreateTaskBackendInput, DispatchTurnBackendInput, FeishuChannelManager,
    FeishuChannelManagerOptions, FeishuManagerChannelDeps, FeishuSettingsUpdate,
    ListTasksBackendOptions, MergeTaskBackendOptions, MergeTaskBackendResult, ProjectsResolver,
    PromoteTaskBackendOptions, PushDeliveryBackendOptions, PushDeliveryBackendResult,
    SuggestDeliveryBackendOptions, SyncPrBackendResult, SyncWorktreeBackendResult,
    visible_models_from_harnesses,
};
use mgs_hub::executor::types::{DispatchMode, DispatchTurnKind};
use mgs_hub::executor::{DeliverySummarizeOptions, DispatchTurnInput, HubExecutor};
use mgs_hub::nodes::{
    LOCAL_NODE_ID, NodeSummary, NodeTunnelServer, ProxyHttpOptions, TunnelHttpRequest,
    parse_scoped_project_id,
};
use mgs_hub::pr_watcher::OwnedGitHubCommandDeps;
use mgs_hub::preview::{PreviewManager, StopPreviewReason};
use mgs_hub::promote::{
    OrchestratePromoteGeneralTaskDeps, OrchestratePromoteGeneralTaskInput,
    PromoteLocalProjectTarget, PromoteTargetCreatedInfo, orchestrate_promote_general_task,
};
use mgs_hub::registry::read_hub_config_in_hub;
use mgs_hub::terminal::TerminalManager;
use mgs_protocol::{
    AttachmentMeta, CascadeSyncItemResult, DeliverySuggestResponse, DiscoveredSkill,
    ElicitationResponsePayload, GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME, MangosteenError,
    MangosteenErrorCode, MangosteenResult, PendingElicitationItem, TaskDeliveryState, TaskDetail,
    TaskInteractionMode, TaskPrLink, TaskState, TaskSummary,
};
use serde::Deserialize;
use serde_json::{Value, json};
use url::form_urlencoded;
use uuid::Uuid;

use crate::event_bus::{RuntimeEventBus, RuntimeEventFilter, RuntimeEventSource};
use crate::hub_api::FeishuChannelService;
use crate::project_api::shared::{BroadcastUiFn, EnsureWatcherFn};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_remote_ws(ws: &ChannelWorkspace) -> bool {
    ws.node_id
        .as_deref()
        .is_some_and(|id| !id.is_empty() && id != LOCAL_NODE_ID)
}

fn encode_segment(raw: &str) -> String {
    form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

fn remote_project_query(ws: &ChannelWorkspace) -> String {
    let local_id = parse_scoped_project_id(&ws.id).local_project_id;
    format!("project={}", encode_segment(&local_id))
}

fn dispatch_kind_str(kind: DispatchTurnKind) -> &'static str {
    match kind {
        DispatchTurnKind::Dispatched => "dispatched",
        DispatchTurnKind::Steered => "steered",
        DispatchTurnKind::Queued => "queued",
        DispatchTurnKind::Checks => "checks",
        DispatchTurnKind::Compacted => "compacted",
    }
}

fn parse_error_code(code: Option<&str>) -> MangosteenErrorCode {
    match code {
        Some("not_found") => MangosteenErrorCode::NotFound,
        Some("not_initialized") => MangosteenErrorCode::NotInitialized,
        Some("invalid_input") => MangosteenErrorCode::InvalidInput,
        Some("conflict") => MangosteenErrorCode::Conflict,
        Some("forbidden") | Some("unauthorized") => MangosteenErrorCode::Forbidden,
        Some("capability_unsupported") => MangosteenErrorCode::CapabilityUnsupported,
        Some("node_offline") => MangosteenErrorCode::NodeOffline,
        Some("payload_too_large") => MangosteenErrorCode::PayloadTooLarge,
        _ => MangosteenErrorCode::ExecutionFailed,
    }
}

fn build_multipart_upload(files: &[mgs_core::attachments::StageUploadInput]) -> (String, Vec<u8>) {
    let boundary = format!("----MangosteenFeishu{}", Uuid::new_v4().simple());
    let mut body = Vec::new();
    for file in files {
        let safe_name = file.name.replace(['"', '\r', '\n'], "_");
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!(
                "Content-Disposition: form-data; name=\"files\"; filename=\"{safe_name}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(&file.bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

fn borrow_gh_deps(owned: &OwnedGitHubCommandDeps) -> GitHubCommandDeps<'_> {
    GitHubCommandDeps {
        which_gh: owned
            .which_gh
            .as_ref()
            .map(|f| f.as_ref() as &(dyn Fn() -> Option<String> + Send + Sync)),
        run_gh: owned.run_gh.as_ref().map(|f| {
            f.as_ref()
                as &(
                     dyn Fn(
                    &str,
                    Vec<String>,
                    mgs_core::github::GhExecOptions,
                ) -> mgs_core::github::RunGhFuture
                         + Send
                         + Sync
                 )
        }),
    }
}

/// Dependencies required to construct [`HubChannelWorkspaceBackend`].
pub struct HubChannelWorkspaceBackendDeps {
    pub hub_dir: PathBuf,
    pub executor: HubExecutor,
    pub node_tunnel: Option<Arc<NodeTunnelServer>>,
    pub preview_manager: Arc<PreviewManager>,
    pub terminal_manager: Arc<TerminalManager>,
    pub event_bus: RuntimeEventBus,
    pub ensure_watcher_for: EnsureWatcherFn,
    pub broadcast_ui: BroadcastUiFn,
    pub resolve_projects: ProjectsResolver,
    pub github_deps: Option<OwnedGitHubCommandDeps>,
}

/// Concrete [`ChannelWorkspaceBackend`] bridging `mgs_hub::channels` with the Hub server's
/// local executor, project registry, preview/terminal managers, event bus, and multi-node tunnel.
pub struct HubChannelWorkspaceBackend {
    hub_dir: PathBuf,
    executor: HubExecutor,
    node_tunnel: Option<Arc<NodeTunnelServer>>,
    preview_manager: Arc<PreviewManager>,
    terminal_manager: Arc<TerminalManager>,
    event_bus: RuntimeEventBus,
    ensure_watcher_for: EnsureWatcherFn,
    broadcast_ui: BroadcastUiFn,
    resolve_projects: ProjectsResolver,
    github_deps: Option<OwnedGitHubCommandDeps>,
}

impl HubChannelWorkspaceBackend {
    pub fn new(deps: HubChannelWorkspaceBackendDeps) -> Self {
        Self {
            hub_dir: deps.hub_dir,
            executor: deps.executor,
            node_tunnel: deps.node_tunnel,
            preview_manager: deps.preview_manager,
            terminal_manager: deps.terminal_manager,
            event_bus: deps.event_bus,
            ensure_watcher_for: deps.ensure_watcher_for,
            broadcast_ui: deps.broadcast_ui,
            resolve_projects: deps.resolve_projects,
            github_deps: deps.github_deps,
        }
    }

    fn assert_online(
        &self,
        ws: &ChannelWorkspace,
    ) -> MangosteenResult<(Arc<NodeTunnelServer>, String)> {
        let node_id = ws
            .node_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| LOCAL_NODE_ID.to_string());
        let Some(tunnel) = self.node_tunnel.as_ref() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                format!(
                    "设备「{}」当前离线，开机重连后可继续操作",
                    ws.node_name.as_deref().unwrap_or(&node_id)
                ),
            ));
        };
        if !tunnel.is_node_online(&node_id) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                format!(
                    "设备「{}」当前离线，开机重连后可继续操作",
                    ws.node_name.as_deref().unwrap_or(&node_id)
                ),
            ));
        }
        Ok((Arc::clone(tunnel), node_id))
    }

    fn release_local_task_runtime(&self, root: &Path, task_id: &str, close_terminal: bool) {
        self.executor
            .evict_task_workers(root, task_id, Some("channel_release"));
        let _ = self
            .preview_manager
            .stop_preview(root, task_id, StopPreviewReason::Cleanup);
        if close_terminal {
            let _ = self.terminal_manager.close_by_task(root, task_id);
        }
    }
}

#[derive(Deserialize)]
struct TaskItemsResponse {
    #[serde(default)]
    items: Vec<TaskSummary>,
}

#[derive(Deserialize)]
struct DetailResponse {
    detail: Option<TaskDetail>,
}

#[derive(Deserialize)]
struct SkillsResponse {
    #[serde(default)]
    skills: Vec<DiscoveredSkill>,
}

#[derive(Deserialize)]
struct ElicitationsResponse {
    #[serde(default)]
    elicitations: Vec<PendingElicitationItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlanMarkdownResponse {
    plan_markdown: Option<String>,
}

#[derive(Deserialize)]
struct CancelledResponse {
    #[serde(default)]
    cancelled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteMergeResponse {
    delivery: TaskDeliveryState,
    #[serde(default)]
    cascade_results: Vec<CascadeSyncItemResult>,
}

#[derive(Deserialize)]
struct RemoteDeliveryResponse {
    delivery: TaskDeliveryState,
}

#[derive(Deserialize)]
struct RemotePrResponse {
    delivery: TaskDeliveryState,
    pr: TaskPrLink,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSyncPrResponse {
    pr: TaskPrLink,
    merged: bool,
    cleaned_worktree: bool,
    retained_worktree: Option<bool>,
    retain_reason: Option<String>,
}

#[derive(Deserialize)]
struct RemoteSyncWorktreeResponse {
    synced: bool,
    conflict: bool,
    message: String,
}

impl ChannelWorkspaceBackend for HubChannelWorkspaceBackend {
    fn list_tasks<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        opts: ListTasksBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<Vec<TaskSummary>>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = Path::new(&ws.root);
                let scope = match opts.scope {
                    Some(BackendListScope::Closed) => ListTasksScope::Closed,
                    Some(BackendListScope::All) => ListTasksScope::All,
                    Some(BackendListScope::Open) | None => ListTasksScope::Open,
                };
                let runtime = self.executor.get_runtime_signals_for_root(root);
                return list_tasks(
                    root,
                    &ListTasksOptions {
                        scope,
                        query: opts.query.as_deref(),
                        runtime_by_task_id: Some(&runtime),
                    },
                );
            }
            let Some(node_id) = ws.node_id.as_deref() else {
                return Ok(Vec::new());
            };
            let Some(tunnel) = self.node_tunnel.as_ref() else {
                return Ok(Vec::new());
            };
            if !tunnel.is_node_online(node_id) {
                return Ok(Vec::new());
            }
            let mut qs = vec![remote_project_query(ws)];
            if let Some(scope) = opts.scope {
                let s = match scope {
                    BackendListScope::Open => "open",
                    BackendListScope::Closed => "closed",
                    BackendListScope::All => "all",
                };
                qs.push(format!("scope={s}"));
            }
            if let Some(q) = opts.query.as_deref()
                && !q.is_empty()
            {
                qs.push(format!("q={}", encode_segment(q)));
            }
            let path = format!("/api/tasks?{}", qs.join("&"));
            match tunnel
                .request_json::<TaskItemsResponse>(node_id, "GET", &path, None, Some(4_000))
                .await
            {
                Ok(res) => Ok(res.items),
                Err(_) => Ok(Vec::new()),
            }
        })
    }

    fn read_task<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<TaskState>>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                return Ok(read_task_state_or_null(Path::new(&ws.root), task_id)
                    .ok()
                    .flatten());
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            match tunnel
                .request_json::<DetailResponse>(&node_id, "GET", &path, None, Some(5_000))
                .await
            {
                Ok(res) => Ok(res.detail.map(|d| d.state)),
                Err(err)
                    if matches!(
                        err.code,
                        MangosteenErrorCode::NotFound | MangosteenErrorCode::NotInitialized
                    ) =>
                {
                    Ok(None)
                }
                Err(err) => Err(err),
            }
        })
    }

    fn create_task<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        input: CreateTaskBackendInput,
    ) -> BoxFuture<'a, MangosteenResult<String>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = Path::new(&ws.root);
                let created = create_task(
                    root,
                    CreateTaskInput {
                        initial_prompt: Some(input.initial_prompt),
                        mode: input.mode,
                        worktree: input.use_worktree.then(|| CreateTaskWorktreeInput {
                            enabled: Some(true),
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                )
                .await?;
                if input.use_worktree && root.join(".git").exists() {
                    let _ = create_task_worktree(
                        root,
                        &created.id,
                        CreateTaskWorktreeOptions {
                            hub_dir: Some(self.hub_dir.clone()),
                            ..Default::default()
                        },
                    )
                    .await;
                }
                return Ok(created.id);
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!("/api/tasks?{}", remote_project_query(ws));
            let mut body = json!({ "useWorktree": input.use_worktree });
            if let Some(mode) = input.mode
                && let Some(obj) = body.as_object_mut()
            {
                obj.insert(
                    "mode".into(),
                    serde_json::to_value(mode).unwrap_or(Value::Null),
                );
            }
            let res: DetailResponse = tunnel
                .request_json(&node_id, "POST", &path, Some(&body), None)
                .await?;
            res.detail.map(|d| d.state.id).ok_or_else(|| {
                MangosteenError::new(MangosteenErrorCode::ExecutionFailed, "远端未返回任务详情")
            })
        })
    }

    fn dispatch_task_turn<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        input: DispatchTurnBackendInput,
    ) -> BoxFuture<'a, MangosteenResult<ChannelDispatchResult>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = Path::new(&ws.root);
                let mut staged_ids: Vec<String> = Vec::new();
                let attachments: Option<Vec<AttachmentMeta>> = if let Some(files) = input.files
                    && !files.is_empty()
                {
                    let staged = stage_upload_in_hub(&self.hub_dir, &files)?;
                    staged_ids = staged.iter().map(|s| s.id.clone()).collect();
                    match claim_task_attachments_in_hub(&self.hub_dir, root, task_id, &staged_ids)
                        .await
                    {
                        Ok(claimed) => {
                            staged_ids.clear();
                            Some(claimed)
                        }
                        Err(err) => {
                            if !staged_ids.is_empty() {
                                discard_staged_attachments_in_hub(&self.hub_dir, &staged_ids);
                            }
                            return Err(err);
                        }
                    }
                } else {
                    None
                };
                let attachment_count = attachments.as_ref().map_or(0, Vec::len);
                let result = self
                    .executor
                    .dispatch_task_turn(
                        root,
                        task_id,
                        DispatchTurnInput {
                            text: input.text,
                            mode: input.mode,
                            attachments,
                            runner_override: input.runner_override,
                            skill_name: input.skill_name,
                            dispatch: Some(DispatchMode::Send),
                            ..Default::default()
                        },
                    )
                    .await;
                let result = match result {
                    Ok(r) => r,
                    Err(err) => {
                        if !staged_ids.is_empty() {
                            discard_staged_attachments_in_hub(&self.hub_dir, &staged_ids);
                        }
                        return Err(err);
                    }
                };
                return Ok(ChannelDispatchResult {
                    kind: dispatch_kind_str(result.kind).to_string(),
                    run_id: result.run_id,
                    checks_all_passed: result.checks_all_passed,
                    attachment_count: Some(attachment_count),
                });
            }

            let (tunnel, node_id) = self.assert_online(ws)?;
            let mut staged_attachment_ids: Vec<String> = Vec::new();
            if let Some(files) = input.files
                && !files.is_empty()
            {
                let (content_type, body_bytes) = build_multipart_upload(&files);
                let req = TunnelHttpRequest::new("POST", "/api/uploads")
                    .with_header("content-type", content_type)
                    .with_bytes_body(body_bytes);
                let upload_res = tunnel
                    .proxy_http(&node_id, req, "/api/uploads", ProxyHttpOptions::default())
                    .await?;
                let upload_bytes = upload_res.body.collect_bytes().await?;
                let upload_json: Option<Value> = serde_json::from_slice(&upload_bytes).ok();
                let atts = upload_json
                    .as_ref()
                    .and_then(|v| v.get("attachments"))
                    .and_then(Value::as_array);
                if upload_res.status >= 400 || atts.is_none() {
                    let msg = upload_json
                        .as_ref()
                        .and_then(|v| v.pointer("/error/message"))
                        .and_then(Value::as_str)
                        .unwrap_or("远端附件上传失败");
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        msg,
                    ));
                }
                staged_attachment_ids = atts
                    .expect("checked")
                    .iter()
                    .filter_map(|a| a.get("id").and_then(Value::as_str).map(ToString::to_string))
                    .collect();
            }

            let path = format!(
                "/api/tasks/{}/turns?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let mut body = json!({
                "text": input.text,
                "dispatch": "send",
            });
            if let Some(obj) = body.as_object_mut() {
                if let Some(mode) = input.mode {
                    obj.insert(
                        "mode".into(),
                        serde_json::to_value(mode).unwrap_or(Value::Null),
                    );
                }
                if !staged_attachment_ids.is_empty() {
                    obj.insert("stagedAttachmentIds".into(), json!(staged_attachment_ids));
                }
                if let Some(runner) = input.runner_override {
                    obj.insert(
                        "runnerOverride".into(),
                        serde_json::to_value(runner).unwrap_or(Value::Null),
                    );
                }
                if let Some(skill) = input.skill_name {
                    obj.insert("skillName".into(), Value::String(skill));
                }
            }
            let res: Value = tunnel
                .request_json(&node_id, "POST", &path, Some(&body), None)
                .await?;
            let nested = res
                .get("result")
                .or_else(|| res.get("dispatch"))
                .unwrap_or(&res);
            Ok(ChannelDispatchResult {
                kind: nested
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("dispatched")
                    .to_string(),
                run_id: nested
                    .get("runId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                checks_all_passed: nested.get("checksAllPassed").and_then(Value::as_bool),
                attachment_count: Some(staged_attachment_ids.len()),
            })
        })
    }

    fn cancel_task_run<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<bool>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                return self
                    .executor
                    .cancel_task_run(Path::new(&ws.root), task_id, None, Default::default())
                    .await;
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/stop?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let res: CancelledResponse = tunnel
                .request_json(&node_id, "POST", &path, Some(&json!({})), None)
                .await?;
            Ok(res.cancelled)
        })
    }

    fn list_pending_elicitations<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
    ) -> BoxFuture<'a, MangosteenResult<Vec<PendingElicitationItem>>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                return Ok(self
                    .executor
                    .list_pending_elicitations(Some(Path::new(&ws.root))));
            }
            let Some(node_id) = ws.node_id.as_deref() else {
                return Ok(Vec::new());
            };
            let Some(tunnel) = self.node_tunnel.as_ref() else {
                return Ok(Vec::new());
            };
            if !tunnel.is_node_online(node_id) {
                return Ok(Vec::new());
            }
            let cached: Vec<PendingElicitationItem> = tunnel
                .list_remote_pending_elicitations()
                .into_iter()
                .filter(|e| e.node_id == node_id && e.item.root == ws.root)
                .map(|e| e.item)
                .collect();
            if !cached.is_empty() {
                return Ok(cached);
            }
            match tunnel
                .request_json::<ElicitationsResponse>(
                    node_id,
                    "GET",
                    "/api/runs/elicitations",
                    None,
                    Some(4_000),
                )
                .await
            {
                Ok(live) => Ok(live
                    .elicitations
                    .into_iter()
                    .filter(|item| item.root == ws.root)
                    .collect()),
                Err(_) => Ok(Vec::new()),
            }
        })
    }

    fn resolve_elicitation<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        run_id: &'a str,
        elicitation_id: &'a str,
        response: ElicitationResponsePayload,
    ) -> BoxFuture<'a, MangosteenResult<()>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let _ = self.executor.resolve_elicitation(
                    run_id,
                    elicitation_id,
                    response,
                    Some("feishu".into()),
                )?;
                return Ok(());
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/runs/{}/elicitations/{}?{}",
                encode_segment(run_id),
                encode_segment(elicitation_id),
                remote_project_query(ws)
            );
            let body = serde_json::to_value(response).unwrap_or(Value::Null);
            let _: Value = tunnel
                .request_json(&node_id, "POST", &path, Some(&body), None)
                .await?;
            Ok(())
        })
    }

    fn is_task_busy(&self, root: &str, task_id: &str) -> bool {
        self.executor.is_task_busy(Path::new(root), task_id, false)
    }

    fn get_active_task_ids_for_root(&self, root: &str) -> Vec<String> {
        self.executor
            .get_active_task_ids_for_root(Path::new(root))
            .into_iter()
            .collect()
    }

    fn list_skills<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
    ) -> BoxFuture<'a, MangosteenResult<Vec<DiscoveredSkill>>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                return Ok(discover_project_skills(Path::new(&ws.root), None).unwrap_or_default());
            }
            let Some(node_id) = ws.node_id.as_deref() else {
                return Ok(Vec::new());
            };
            let Some(tunnel) = self.node_tunnel.as_ref() else {
                return Ok(Vec::new());
            };
            if !tunnel.is_node_online(node_id) {
                return Ok(Vec::new());
            }
            let path = format!("/api/skills?{}", remote_project_query(ws));
            match tunnel
                .request_json::<SkillsResponse>(node_id, "GET", &path, None, Some(4_000))
                .await
            {
                Ok(res) => Ok(res.skills),
                Err(_) => Ok(Vec::new()),
            }
        })
    }

    fn get_task_diff<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<TaskDiffResponse>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                return get_task_diff(Path::new(&ws.root), task_id, GetTaskDiffOptions::default())
                    .await;
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/diff?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            tunnel
                .request_json(&node_id, "GET", &path, None, Some(10_000))
                .await
        })
    }

    fn read_task_plan<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                return Ok(read_task_plan_markdown(Path::new(&ws.root), task_id)
                    .ok()
                    .flatten());
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/plan?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            match tunnel
                .request_json::<PlanMarkdownResponse>(&node_id, "GET", &path, None, Some(5_000))
                .await
            {
                Ok(res) => Ok(res.plan_markdown),
                Err(_) => Ok(None),
            }
        })
    }

    fn set_task_mode<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        mode: TaskInteractionMode,
    ) -> BoxFuture<'a, MangosteenResult<()>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let _ = update_task_meta(
                    Path::new(&ws.root),
                    task_id,
                    UpdateTaskMetaPatch {
                        mode: Some(mode),
                        ..Default::default()
                    },
                    UpdateTaskMetaOptions::default(),
                )
                .await?;
                return Ok(());
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let body = json!({ "mode": mode });
            let _: Value = tunnel
                .request_json(&node_id, "PATCH", &path, Some(&body), Some(5_000))
                .await?;
            Ok(())
        })
    }

    fn suggest_delivery<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: SuggestDeliveryBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<DeliverySuggestResponse>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                return self
                    .executor
                    .summarize_delivery(
                        Path::new(&ws.root),
                        task_id,
                        DeliverySummarizeOptions {
                            target: opts.target,
                            force: opts.force,
                            timeout_ms: None,
                        },
                    )
                    .await;
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/deliver/suggest?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let mut body = json!({});
            if let Some(obj) = body.as_object_mut() {
                if let Some(target) = opts.target {
                    obj.insert(
                        "target".into(),
                        serde_json::to_value(target).unwrap_or(Value::Null),
                    );
                }
                if opts.force {
                    obj.insert("force".into(), json!(true));
                }
            }
            tunnel
                .request_json(&node_id, "POST", &path, Some(&body), Some(45_000))
                .await
        })
    }

    fn merge_task_to_main<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: MergeTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<MergeTaskBackendResult>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = PathBuf::from(&ws.root);
                let tid = task_id.to_string();
                let res = self
                    .executor
                    .with_exclusive_task_lock(
                        &root,
                        &tid,
                        "任务正在运行中，请等待当前运行完成或停止后再合入主干",
                        || async {
                            self.release_local_task_runtime(&root, &tid, true);
                            let mut active_ids: HashSet<String> =
                                self.executor.get_active_task_ids_for_root(&root);
                            active_ids.remove(&tid);
                            merge_task_to_main(
                                &root,
                                &tid,
                                MergeTaskToMainOptions {
                                    commit_message: opts.commit_message,
                                    target_branch: None,
                                    delete_source_branch: false,
                                    push: opts.push,
                                    remote: opts.remote,
                                    active_task_ids: Some(active_ids),
                                },
                            )
                            .await
                        },
                    )
                    .await?;
                return Ok(MergeTaskBackendResult {
                    delivery: res.delivery,
                    cascade_results: res.cascade_results,
                });
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/deliver/merge?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let mut body = json!({});
            if let Some(obj) = body.as_object_mut() {
                if let Some(msg) = opts.commit_message {
                    obj.insert("commitMessage".into(), Value::String(msg));
                }
                if opts.push {
                    obj.insert("push".into(), json!(true));
                }
                if let Some(remote) = opts.remote {
                    obj.insert("remote".into(), Value::String(remote));
                }
            }
            let res: RemoteMergeResponse = tunnel
                .request_json(&node_id, "POST", &path, Some(&body), Some(90_000))
                .await?;
            Ok(MergeTaskBackendResult {
                delivery: res.delivery,
                cascade_results: res.cascade_results,
            })
        })
    }

    fn commit_task_attached_branch<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: CommitBranchBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<CommitBranchBackendResult>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = PathBuf::from(&ws.root);
                let tid = task_id.to_string();
                let res = self
                    .executor
                    .with_exclusive_task_lock(
                        &root,
                        &tid,
                        "任务正在运行中，请等待当前运行完成或停止后再提交分支",
                        || async {
                            if opts.release_local_worktree != Some(false) {
                                self.release_local_task_runtime(&root, &tid, true);
                            } else {
                                self.executor.evict_task_workers(
                                    &root,
                                    &tid,
                                    Some("channel_commit"),
                                );
                            }
                            commit_task_attached_branch(
                                &root,
                                &tid,
                                CommitTaskAttachedBranchOptions {
                                    commit_message: opts.commit_message,
                                    push: opts.push,
                                    remote: opts.remote,
                                    release_local_worktree: opts.release_local_worktree,
                                },
                            )
                            .await
                        },
                    )
                    .await?;
                return Ok(CommitBranchBackendResult {
                    delivery: res.delivery,
                });
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/deliver/commit?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let mut body = json!({});
            if let Some(obj) = body.as_object_mut() {
                if let Some(msg) = opts.commit_message {
                    obj.insert("commitMessage".into(), Value::String(msg));
                }
                if opts.push {
                    obj.insert("push".into(), json!(true));
                }
                if let Some(remote) = opts.remote {
                    obj.insert("remote".into(), Value::String(remote));
                }
                if let Some(rel) = opts.release_local_worktree {
                    obj.insert("releaseLocalWorktree".into(), json!(rel));
                }
            }
            let res: RemoteDeliveryResponse = tunnel
                .request_json(&node_id, "POST", &path, Some(&body), Some(90_000))
                .await?;
            Ok(CommitBranchBackendResult {
                delivery: res.delivery,
            })
        })
    }

    fn push_task_delivery<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: PushDeliveryBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<PushDeliveryBackendResult>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let res = push_task_delivery_to_remote(
                    Path::new(&ws.root),
                    task_id,
                    PushTaskDeliveryOptions {
                        remote: opts.remote,
                        expected_commit_hash: opts.expected_commit_hash,
                    },
                )
                .await?;
                return Ok(PushDeliveryBackendResult {
                    delivery: res.delivery,
                });
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/deliver/push?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let mut body = json!({});
            if let Some(obj) = body.as_object_mut() {
                if let Some(remote) = opts.remote {
                    obj.insert("remote".into(), Value::String(remote));
                }
                if let Some(hash) = opts.expected_commit_hash {
                    obj.insert("expectedCommitHash".into(), Value::String(hash));
                }
            }
            let res: RemoteDeliveryResponse = tunnel
                .request_json(&node_id, "POST", &path, Some(&body), Some(65_000))
                .await?;
            Ok(PushDeliveryBackendResult {
                delivery: res.delivery,
            })
        })
    }

    fn create_task_pr<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: CreatePrBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<CreatePrBackendResult>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = PathBuf::from(&ws.root);
                let tid = task_id.to_string();
                let res = self
                    .executor
                    .with_exclusive_task_lock(
                        &root,
                        &tid,
                        "任务正在运行中，请等待当前运行完成或停止后再创建或更新 PR",
                        || async {
                            if opts.release_local_worktree {
                                self.release_local_task_runtime(&root, &tid, true);
                            } else {
                                self.executor
                                    .evict_task_workers(&root, &tid, Some("channel_pr"));
                            }
                            let borrowed_gh: Option<GitHubCommandDeps<'_>> =
                                self.github_deps.as_ref().map(borrow_gh_deps);
                            create_task_pr(
                                &root,
                                &tid,
                                CreateTaskPrOptions {
                                    commit_message: opts.commit_message,
                                    pr_title: opts.pr_title,
                                    pr_body: opts.pr_body,
                                    base_branch: opts.base_branch,
                                    release_local_worktree: opts.release_local_worktree,
                                    github_deps: borrowed_gh.as_ref(),
                                },
                            )
                            .await
                        },
                    )
                    .await?;
                return Ok(CreatePrBackendResult {
                    delivery: res.delivery,
                    pr: res.pr,
                });
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/deliver/pr?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let mut body = json!({});
            if let Some(obj) = body.as_object_mut() {
                if let Some(msg) = opts.commit_message {
                    obj.insert("commitMessage".into(), Value::String(msg));
                }
                if let Some(title) = opts.pr_title {
                    obj.insert("prTitle".into(), Value::String(title));
                }
                if let Some(b) = opts.pr_body {
                    obj.insert("prBody".into(), Value::String(b));
                }
                if let Some(base) = opts.base_branch {
                    obj.insert("baseBranch".into(), Value::String(base));
                }
                if opts.release_local_worktree {
                    obj.insert("releaseLocalWorktree".into(), json!(true));
                }
            }
            let res: RemotePrResponse = tunnel
                .request_json(&node_id, "POST", &path, Some(&body), Some(90_000))
                .await?;
            Ok(CreatePrBackendResult {
                delivery: res.delivery,
                pr: res.pr,
            })
        })
    }

    fn sync_task_pr<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<SyncPrBackendResult>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = PathBuf::from(&ws.root);
                let tid = task_id.to_string();
                let exec_busy = self.executor.clone();
                let root_busy = root.clone();
                let tid_busy = tid.clone();
                let exec_lock = self.executor.clone();
                let root_lock = root.clone();
                let tid_lock = tid.clone();
                let borrowed_gh: Option<GitHubCommandDeps<'_>> =
                    self.github_deps.as_ref().map(borrow_gh_deps);
                let res = sync_task_pr_status(
                    &root,
                    &tid,
                    SyncTaskPrStatusOptions {
                        github_deps: borrowed_gh.as_ref(),
                        is_task_busy: self.executor.is_task_busy(&root, &tid, true),
                        check_task_busy: Some(Arc::new(move || {
                            exec_busy.is_task_busy(&root_busy, &tid_busy, true)
                        })),
                        with_cleanup_lock: Some(Arc::new(move |fut| {
                            let exec = exec_lock.clone();
                            let r = root_lock.clone();
                            let t = tid_lock.clone();
                            Box::pin(async move {
                                exec.with_exclusive_task_lock(
                                    &r,
                                    &t,
                                    "当前任务正在运行，无法清理 Worktree",
                                    || fut,
                                )
                                .await
                            })
                        })),
                        ..Default::default()
                    },
                )
                .await?;
                if res.cleaned_worktree {
                    self.release_local_task_runtime(&root, &tid, true);
                }
                return Ok(SyncPrBackendResult {
                    pr: res.pr,
                    merged: res.merged,
                    cleaned_worktree: res.cleaned_worktree,
                    retained_worktree: res.retained_worktree,
                    retain_reason: res.retain_reason.and_then(|r| {
                        serde_json::to_value(r)
                            .ok()
                            .and_then(|v| v.as_str().map(ToString::to_string))
                    }),
                });
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/deliver/sync-pr?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let res: RemoteSyncPrResponse = tunnel
                .request_json(&node_id, "POST", &path, Some(&json!({})), Some(30_000))
                .await?;
            Ok(SyncPrBackendResult {
                pr: res.pr,
                merged: res.merged,
                cleaned_worktree: res.cleaned_worktree,
                retained_worktree: res.retained_worktree,
                retain_reason: res.retain_reason,
            })
        })
    }

    fn sync_worktree_with_main<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<SyncWorktreeBackendResult>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = PathBuf::from(&ws.root);
                let tid = task_id.to_string();
                let res = self
                    .executor
                    .with_exclusive_task_lock(
                        &root,
                        &tid,
                        "任务正在运行中，请等待当前运行完成或停止后再同步主干",
                        || async {
                            self.executor.evict_task_workers(
                                &root,
                                &tid,
                                Some("channel_sync_worktree"),
                            );
                            sync_task_worktree_with_main(&root, &tid).await
                        },
                    )
                    .await?;
                return Ok(SyncWorktreeBackendResult {
                    synced: res.synced,
                    conflict: res.conflict,
                    message: res.message,
                });
            }
            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/worktree/sync?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let res: RemoteSyncWorktreeResponse = tunnel
                .request_json(&node_id, "POST", &path, Some(&json!({})), Some(30_000))
                .await?;
            Ok(SyncWorktreeBackendResult {
                synced: res.synced,
                conflict: res.conflict,
                message: res.message,
            })
        })
    }

    fn close_task<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        opts: CloseTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<ChannelCloseTaskResult>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                let root = PathBuf::from(&ws.root);
                let tid = task_id.to_string();
                if opts.discard_worktree.is_none() {
                    let check = cleanup_task_worktree(
                        &root,
                        &tid,
                        CleanupTaskWorktreeOptions {
                            dry_run: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                    if check.had_unsaved_work {
                        return Ok(ChannelCloseTaskResult {
                            closed: false,
                            needs_worktree_decision: Some(true),
                            message: Some(
                                "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘。"
                                    .to_string(),
                            ),
                            worktree_cleaned: None,
                        });
                    }
                }
                let discard = opts.discard_worktree;
                return self
                    .executor
                    .with_task_drain_lock(
                        &root,
                        &tid,
                        discard == Some(true),
                        Some(5_000),
                        || async {
                            self.executor
                                .evict_task_workers(&root, &tid, Some("channel_close"));
                            let _ = self.preview_manager.stop_preview(
                                &root,
                                &tid,
                                StopPreviewReason::Cleanup,
                            );
                            let cleanup = cleanup_task_worktree(
                                &root,
                                &tid,
                                CleanupTaskWorktreeOptions {
                                    force: discard == Some(true),
                                    delete_branch: true,
                                    ..Default::default()
                                },
                            )
                            .await?;
                            if cleanup.cleaned {
                                let _ = self.terminal_manager.close_by_task(&root, &tid);
                            }
                            if cleanup.had_unsaved_work && discard.is_none() {
                                return Ok(ChannelCloseTaskResult {
                                    closed: false,
                                    needs_worktree_decision: Some(true),
                                    message: Some(
                                        "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘。"
                                            .to_string(),
                                    ),
                                    worktree_cleaned: None,
                                });
                            }
                            close_task(&root, &tid).await?;
                            Ok(ChannelCloseTaskResult {
                                closed: true,
                                needs_worktree_decision: None,
                                message: None,
                                worktree_cleaned: Some(cleanup.cleaned),
                            })
                        },
                    )
                    .await;
            }

            let (tunnel, node_id) = self.assert_online(ws)?;
            let path = format!(
                "/api/tasks/{}/close?{}",
                encode_segment(task_id),
                remote_project_query(ws)
            );
            let body = match opts.discard_worktree {
                Some(d) => json!({ "discardWorktree": d }),
                None => json!({}),
            };
            let req = TunnelHttpRequest::new("POST", &path)
                .with_header("content-type", "application/json; charset=utf-8")
                .with_bytes_body(serde_json::to_vec(&body).unwrap_or_default());
            let res = tunnel
                .proxy_http(&node_id, req, &path, ProxyHttpOptions::default())
                .await?;
            let status = res.status;
            let bytes = res.body.collect_bytes().await?;
            let parsed: Option<Value> = serde_json::from_slice(&bytes).ok();
            if status == 409
                && parsed
                    .as_ref()
                    .and_then(|v| v.get("needsWorktreeDecision"))
                    .and_then(Value::as_bool)
                    == Some(true)
            {
                let msg = parsed
                    .as_ref()
                    .and_then(|v| v.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("此任务沙箱中存在未合并代码改动，请确认关闭方式。")
                    .to_string();
                return Ok(ChannelCloseTaskResult {
                    closed: false,
                    needs_worktree_decision: Some(true),
                    message: Some(msg),
                    worktree_cleaned: None,
                });
            }
            if status >= 400 {
                let code = parse_error_code(
                    parsed
                        .as_ref()
                        .and_then(|v| v.pointer("/error/code"))
                        .and_then(Value::as_str),
                );
                let msg = parsed
                    .as_ref()
                    .and_then(|v| v.pointer("/error/message"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("关闭任务失败（HTTP {status}）"));
                return Err(MangosteenError::new(code, msg));
            }
            Ok(ChannelCloseTaskResult {
                closed: true,
                needs_worktree_decision: None,
                message: None,
                worktree_cleaned: Some(
                    parsed
                        .as_ref()
                        .and_then(|v| v.get("worktreeCleaned"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                ),
            })
        })
    }

    fn promote_general_task<'a>(
        &'a self,
        source_ws: &'a ChannelWorkspace,
        source_task_id: &'a str,
        target_ws: &'a ChannelWorkspace,
        opts: PromoteTaskBackendOptions,
    ) -> BoxFuture<'a, MangosteenResult<ChannelPromoteTaskResult>> {
        Box::pin(async move {
            let target_ws_clone = target_ws.clone();
            let resolve_projects = Arc::clone(&self.resolve_projects);
            let hub_dir = self.hub_dir.clone();
            let broadcast_src = Arc::clone(&self.broadcast_ui);
            let broadcast_dst = Arc::clone(&self.broadcast_ui);
            let ensure_watcher = Arc::clone(&self.ensure_watcher_for);

            let promote_bridge = self.node_tunnel.as_ref().map(|t| t.promote_bridge());
            let resolve_local = |project_id: &str| {
                if project_id == target_ws_clone.id && !is_remote_ws(&target_ws_clone) {
                    return Some(PromoteLocalProjectTarget {
                        id: target_ws_clone.id.clone(),
                        name: target_ws_clone.name.clone(),
                        root: PathBuf::from(&target_ws_clone.root),
                    });
                }
                if let Some(p) = (resolve_projects)()
                    .into_iter()
                    .find(|p| p.id == project_id && !is_remote_ws(p))
                {
                    return Some(PromoteLocalProjectTarget {
                        id: p.id,
                        name: p.name,
                        root: PathBuf::from(p.root),
                    });
                }
                read_hub_config_in_hub(&hub_dir)
                    .projects
                    .into_iter()
                    .find(|p| p.id == project_id)
                    .map(|p| PromoteLocalProjectTarget {
                        id: p.id,
                        name: p.name,
                        root: PathBuf::from(p.root),
                    })
            };
            let on_source_updated = |src_root: &Path, src_id: &str| {
                broadcast_src(json!({
                    "type": "task.updated",
                    "root": src_root.to_string_lossy(),
                    "projectId": GENERAL_WORKSPACE_ID,
                    "taskId": src_id,
                }));
            };
            let on_target_created = |info: PromoteTargetCreatedInfo| {
                if !info.is_remote {
                    ensure_watcher(&info.target_root);
                }
                let mut task_ev = json!({
                    "type": "task.updated",
                    "root": info.target_root.to_string_lossy(),
                    "projectId": info.target_project_id,
                    "taskId": info.task_id,
                });
                if let Some(nid) = &info.node_id
                    && let Some(obj) = task_ev.as_object_mut()
                {
                    obj.insert("nodeId".into(), Value::String(nid.clone()));
                }
                broadcast_dst(task_ev);
                let mut hub_ev = json!({
                    "type": "hub.updated",
                    "reason": "task.promoted",
                    "projectId": info.target_project_id,
                    "at": now_ms(),
                });
                if let Some(nid) = &info.node_id
                    && let Some(obj) = hub_ev.as_object_mut()
                {
                    obj.insert("nodeId".into(), Value::String(nid.clone()));
                }
                broadcast_dst(hub_ev);
            };

            let res = orchestrate_promote_general_task(
                OrchestratePromoteGeneralTaskInput {
                    source_root: PathBuf::from(&source_ws.root),
                    source_task_id: source_task_id.to_string(),
                    target_project_id: target_ws.id.clone(),
                    title: opts.title,
                    use_worktree: None,
                    branch_mode: None,
                    branch: None,
                    branch_source: None,
                    base_branch: None,
                    close_source: opts.close_source,
                    initial_prompt: None,
                    runner_override: None,
                },
                OrchestratePromoteGeneralTaskDeps {
                    executor: &self.executor,
                    node_tunnel: promote_bridge
                        .as_ref()
                        .map(|b| b as &dyn mgs_hub::promote::RemotePromoteBridge),
                    resolve_local_project: &resolve_local,
                    on_source_updated: Some(&on_source_updated),
                    on_target_created: Some(&on_target_created),
                },
            )
            .await?;

            Ok(ChannelPromoteTaskResult {
                project_id: res.project_id,
                project_name: res.project_name,
                target_root: res.target_root.to_string_lossy().to_string(),
                node_id: res.node_id,
                task_id: res.task_id,
                task_title: res.task_title,
                copied_plan: res.copied_plan,
                copied_attachments_count: res.copied_attachments_count,
                has_summary: res.has_summary,
                source_closed: res.source_closed,
                source_close_skipped_reason: res.source_close_skipped_reason,
                source_update_error: res.source_update_error,
            })
        })
    }

    fn read_attachment<'a>(
        &'a self,
        ws: &'a ChannelWorkspace,
        task_id: &'a str,
        attachment: &'a AttachmentMeta,
    ) -> BoxFuture<'a, MangosteenResult<Option<Vec<u8>>>> {
        Box::pin(async move {
            if !is_remote_ws(ws) {
                return Ok(
                    serve_task_attachment(Path::new(&ws.root), task_id, &attachment.id)
                        .ok()
                        .map(|s| s.bytes),
                );
            }
            let Some(node_id) = ws.node_id.as_deref() else {
                return Ok(None);
            };
            let Some(tunnel) = self.node_tunnel.as_ref() else {
                return Ok(None);
            };
            if !tunnel.is_node_online(node_id) {
                return Ok(None);
            }
            let path = format!(
                "/api/tasks/{}/attachments/{}?{}",
                encode_segment(task_id),
                encode_segment(&attachment.id),
                remote_project_query(ws)
            );
            let req = TunnelHttpRequest::new("GET", &path);
            let Ok(res) = tunnel
                .proxy_http(
                    node_id,
                    req,
                    &path,
                    ProxyHttpOptions {
                        timeout_ms: Some(10_000),
                        ..Default::default()
                    },
                )
                .await
            else {
                return Ok(None);
            };
            if res.status >= 400 {
                return Ok(None);
            }
            Ok(res.body.collect_bytes().await.ok())
        })
    }

    fn list_models_for_node(&self, node_id: &str) -> Option<Vec<ChannelModelOption>> {
        if node_id.is_empty() || node_id == LOCAL_NODE_ID || self.node_tunnel.is_none() {
            let harnesses = self.executor.get_harnesses_snapshot();
            let cfg = read_hub_config_in_hub(&self.hub_dir);
            return Some(visible_models_from_harnesses(
                &harnesses,
                cfg.model_visibility.as_ref(),
            ));
        }
        let tunnel = self.node_tunnel.as_ref()?;
        let local_placeholder = NodeSummary {
            id: LOCAL_NODE_ID.to_string(),
            name: "local".to_string(),
            is_local: true,
            online: true,
            runtime_id: None,
            protocol_version: None,
            capabilities: None,
            duplicate_runtime_warning: None,
            platform: None,
            arch: None,
            version: None,
            commit: None,
            hostname: None,
            created_at: None,
            last_seen_at: Some(now_ms()),
            connected_at: None,
            project_count: 0,
            harnesses: Vec::new(),
            active_cooldowns: Vec::new(),
            pool_cooldowns: Default::default(),
            model_visibility: None,
            terminal: None,
        };
        let node = tunnel
            .list_node_summaries(local_placeholder)
            .unwrap_or_default()
            .into_iter()
            .find(|n| n.id == node_id);
        Some(match node {
            Some(n) => visible_models_from_harnesses(&n.harnesses, n.model_visibility.as_ref()),
            None => Vec::new(),
        })
    }

    fn get_node_display_name(&self, node_id: &str) -> Option<String> {
        if node_id.is_empty() || node_id == LOCAL_NODE_ID {
            return Some("本机".to_string());
        }
        self.node_tunnel
            .as_ref()
            .map(|t| t.get_node_display_name(node_id))
            .or_else(|| Some(node_id.to_string()))
    }

    fn subscribe(&self, listener: ChannelEventListener) -> ChannelEventUnsubscribe {
        let sub = self.event_bus.subscribe(
            Some(RuntimeEventFilter::default()),
            Arc::new(move |ev, src| {
                let mut cloned = ev.clone();
                if src == RuntimeEventSource::Local
                    && cloned.get("nodeId").is_none()
                    && let Some(obj) = cloned.as_object_mut()
                {
                    obj.insert("nodeId".into(), Value::String(LOCAL_NODE_ID.to_string()));
                }
                listener(cloned);
            }),
        );
        ChannelEventUnsubscribe::new(move || sub.unsubscribe())
    }
}

/// Bridges `mgs_hub::channels::FeishuChannelManager` to `mgs_server::hub_api::FeishuChannelService`.
pub struct FeishuManagerServiceAdapter {
    manager: FeishuChannelManager,
}

impl FeishuManagerServiceAdapter {
    pub fn new(manager: FeishuChannelManager) -> Self {
        Self { manager }
    }

    pub fn manager(&self) -> &FeishuChannelManager {
        &self.manager
    }
}

impl FeishuChannelService for FeishuManagerServiceAdapter {
    fn get_settings(&self) -> Value {
        serde_json::to_value(self.manager.get_settings()).unwrap_or_else(|_| json!({}))
    }

    fn update<'a>(
        &'a self,
        patch: Value,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<Value>> + Send + 'a>> {
        Box::pin(async move {
            let input: FeishuSettingsUpdate = serde_json::from_value(patch).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("飞书配置参数格式无效: {err}"),
                )
            })?;
            let view = self.manager.update(input).await?;
            serde_json::to_value(view).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("序列化飞书配置失败: {err}"),
                )
            })
        })
    }

    fn send_test<'a>(&'a self) -> Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send + 'a>> {
        Box::pin(async move { self.manager.send_test().await })
    }

    fn clear_focus(&self, task_id: Option<&str>) -> MangosteenResult<()> {
        self.manager.clear_focus(task_id)
    }

    fn notify_attention(&self, event: Value) {
        let Some(root) = event.get("root").and_then(Value::as_str) else {
            return;
        };
        let Some(task_id) = event.get("taskId").and_then(Value::as_str) else {
            return;
        };
        let Some(kind) = event.get("kind").and_then(Value::as_str) else {
            return;
        };
        let title = event
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let body = event
            .get("body")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let node_id = event
            .get("nodeId")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let at = event.get("at").and_then(Value::as_i64);
        self.manager.notify_attention(ChannelAttentionEvent {
            root: root.to_string(),
            task_id: task_id.to_string(),
            node_id,
            kind: kind.to_string(),
            title,
            body,
            at,
        });
    }

    fn start<'a>(&'a self) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            self.manager.start().await;
        })
    }

    fn stop(&self) {
        self.manager.stop();
    }
}

/// Parameters for constructing the default Hub-mode Feishu channel service.
pub struct BuildHubFeishuServiceParams {
    pub hub_dir: PathBuf,
    pub general_root: PathBuf,
    pub executor: HubExecutor,
    pub node_tunnel: Option<Arc<NodeTunnelServer>>,
    pub preview_manager: Arc<PreviewManager>,
    pub terminal_manager: Arc<TerminalManager>,
    pub event_bus: RuntimeEventBus,
    pub ensure_watcher_for: EnsureWatcherFn,
    pub broadcast_ui: BroadcastUiFn,
    pub github_deps: Option<OwnedGitHubCommandDeps>,
}

/// Builds the default Hub-mode [`FeishuChannelManager`] wrapped in [`FeishuManagerServiceAdapter`].
pub fn build_hub_feishu_service(
    params: BuildHubFeishuServiceParams,
) -> Arc<dyn FeishuChannelService> {
    let hub_dir_proj = params.hub_dir.clone();
    let tunnel_proj = params.node_tunnel.clone();
    let resolve_projects: ProjectsResolver = Arc::new(move || {
        let mut out: Vec<ChannelWorkspace> = read_hub_config_in_hub(&hub_dir_proj)
            .projects
            .into_iter()
            .filter(|p| Path::new(&p.root).is_dir())
            .map(|p| ChannelWorkspace {
                id: p.id,
                name: p.name,
                root: p.root,
                node_id: Some(LOCAL_NODE_ID.to_string()),
                node_name: None,
                online: Some(true),
                is_general: None,
            })
            .collect();
        if let Some(ref tunnel) = tunnel_proj
            && let Ok(remote_projects) = tunnel.list_remote_projects()
        {
            for p in remote_projects {
                out.push(ChannelWorkspace {
                    id: p.project.id,
                    name: p.project.name,
                    root: p.project.root,
                    node_id: Some(p.node_id),
                    node_name: Some(p.node_name),
                    online: Some(p.node_online),
                    is_general: None,
                });
            }
        }
        out
    });

    let backend = Arc::new(HubChannelWorkspaceBackend::new(
        HubChannelWorkspaceBackendDeps {
            hub_dir: params.hub_dir.clone(),
            executor: params.executor.clone(),
            node_tunnel: params.node_tunnel,
            preview_manager: params.preview_manager,
            terminal_manager: params.terminal_manager,
            event_bus: params.event_bus,
            ensure_watcher_for: Arc::clone(&params.ensure_watcher_for),
            broadcast_ui: Arc::clone(&params.broadcast_ui),
            resolve_projects: Arc::clone(&resolve_projects),
            github_deps: params.github_deps,
        },
    ));

    let exec_harnesses = params.executor;
    let watcher_upd = params.ensure_watcher_for;
    let broadcast_upd = Arc::clone(&params.broadcast_ui);
    let broadcast_status = params.broadcast_ui;

    let manager = FeishuChannelManager::new(FeishuChannelManagerOptions {
        channel: FeishuManagerChannelDeps {
            general: ChannelWorkspace {
                id: GENERAL_WORKSPACE_ID.to_string(),
                name: GENERAL_WORKSPACE_NAME.to_string(),
                root: params.general_root.to_string_lossy().to_string(),
                node_id: Some(LOCAL_NODE_ID.to_string()),
                node_name: None,
                online: Some(true),
                is_general: Some(true),
            },
            projects: resolve_projects,
            backend,
            list_models: None,
            harnesses_snapshot: Some(Arc::new(move || exec_harnesses.get_harnesses_snapshot())),
            progress_throttle_ms: None,
            on_task_updated: Arc::new(move |ev| {
                watcher_upd(Path::new(&ev.root));
                broadcast_upd(json!({
                    "type": "task.updated",
                    "root": ev.root,
                    "taskId": ev.id,
                }));
                if ev.project_updated {
                    broadcast_upd(json!({
                        "type": "project.updated",
                        "root": ev.root,
                    }));
                }
            }),
        },
        on_status_change: Arc::new(move || {
            broadcast_status(json!({
                "type": "channel.updated",
                "channel": "feishu",
                "at": now_ms(),
            }));
        }),
        hub_dir: Some(params.hub_dir),
        start_channel: None,
        store: None,
        read_env: None,
    });

    Arc::new(FeishuManagerServiceAdapter::new(manager))
}
