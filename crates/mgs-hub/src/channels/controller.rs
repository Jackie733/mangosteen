//! Channel-agnostic remote console controller.
//!
//! Maintains a persistent "focus task": plain text (and images/files) continues the focus,
//! quoting a bot message targets (and focuses) that message's task, and only `/new` or a
//! missing focus creates a new task. Handles all slash commands, natural delivery guardrails,
//! throttled progress card patching, elicitation Q&A, and 33 interactive card actions.
//!
//! Mirrors `src/hub/channels/controller.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_core::attachments::{StageUploadInput, detect_raster_image_format};
use mgs_core::engine::{
    DeliveryVerificationCheckSignal, DeliveryVerificationReviewSignal, DeliveryVerificationSignal,
    TargetBranchCheckedOutIn, TaskDiffResponse, build_fallback_delivery_text,
    format_review_fix_prompt,
};
use mgs_core::review_evidence::select_review;
use mgs_core::review_report::format_review_report_markdown;
use mgs_protocol::{
    AgentAction, AgentRunRecord, ElicitationAction, ElicitationResponsePayload, ElicitationValue,
    MangosteenError, MangosteenErrorCode, MangosteenResult, ModelTarget, PendingElicitationItem,
    PrState, ReasoningEffort, ReviewFindingDisposition, RunStatus, RunTraceEvent,
    RunTraceEventPayload, TaskBranchMode, TaskDeliveryMode, TaskDerivedStatus, TaskInteractionMode,
    TaskMessage, TaskMessageRole, TaskState, TaskStatus, TaskSummary,
};
use rand::RngCore;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tokio::task::JoinHandle;

use crate::channels::cards::{
    AttentionCardPayload, CardToastType, ChannelCardActionResult, ChannelCardPayload,
    ChannelOutboundMessage, CloseConfirmCardPayload, DeliverCardExistingPr, DeliverCardMode,
    DeliverCardPayload, DeliverCardPhase, DeliverTargetCheckedOutIn, DiffCardFileItem,
    DiffCardPayload, ElicitationCardPayload, ElicitationResolvedStatus, ModelsCardItem,
    ModelsCardPayload, PlanCardPayload, ProgressCardKind, ProgressCardPayload, ProgressCardPhase,
    ProjectsCardItem, ProjectsCardPayload, PromoteCardPayload, PromoteCardPhase,
    PromoteCardPreviousItem, PromoteCardProjectItem, ResultCardAction, ResultCardImage,
    ResultCardPayload, ResultCardStatus, StatusCardPayload, TasksCardItem, TasksCardPayload,
};
use crate::channels::channel_store::{
    ChannelStore, MessageRef, OutboundKind, TaskRef, normalize_task_ref_node_id, same_task_ref,
    task_key,
};
use crate::channels::format::{
    MAX_REPLY_CHARS, ToolProgressInput, detect_natural_delivery_intent, extract_markdown_outline,
    format_elicitation, format_tool_progress_label, parse_elicitation_answer,
    parse_elicitation_form_values, sanitize_markdown_for_feishu, split_markdown_chunks,
    status_label, task_header, truncate_body,
};
use crate::channels::router::{
    CHANNEL_HELP, ChannelIntent, CoreAgentSlashCommand, DeliverIntentMode, ModelSlotScope,
    PlanSubcommand, drop_first_token, parse_channel_text,
};
use crate::channels::workspace_backend::{
    BackendListScope, BoxFuture, ChannelEventUnsubscribe, ChannelModelOption, ChannelWorkspace,
    ChannelWorkspaceBackend, CloseTaskBackendOptions, CommitBranchBackendOptions,
    CreatePrBackendOptions, CreateTaskBackendInput, DispatchTurnBackendInput,
    ListTasksBackendOptions, MergeTaskBackendOptions, PromoteTaskBackendOptions,
    PushDeliveryBackendOptions, SuggestDeliveryBackendOptions,
};

const LIST_LIMIT: usize = 10;
const MODEL_LIST_LIMIT: usize = 25;
const DIFF_FILES_LIMIT: usize = 15;
const RESULT_IMAGES_LIMIT: usize = 4;
const MAX_UPLOAD_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const PREVIEW_CHARS: usize = 500;
const PLAN_INLINE_LIMIT: usize = 5_000;
const PLAN_PREVIEW_LIMIT: usize = 4_200;
pub const DEFAULT_PROGRESS_THROTTLE_MS: u64 = 2_500;
const MAX_ESCAPE_CACHE: usize = 40;

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InboundResourceType {
    Image,
    File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundResource {
    #[serde(rename = "type")]
    pub resource_type: InboundResourceType,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Already-authorized inbound message from the channel owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundMessage {
    pub message_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<Vec<InboundResource>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAttentionEvent {
    pub root: String,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub kind: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelCardActionContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form_value: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelTaskUpdatedEvent {
    pub root: String,
    pub id: String,
    pub project_updated: bool,
}

/// Platform transport callbacks injected into `ChannelController`.
pub trait ChannelTransport: Send + Sync {
    fn send<'a>(
        &'a self,
        message: ChannelOutboundMessage,
        uuid: String,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>>;

    fn supports_update_message(&self) -> bool {
        false
    }

    fn update_message<'a>(
        &'a self,
        _message_id: &'a str,
        _message: ChannelOutboundMessage,
    ) -> BoxFuture<'a, MangosteenResult<bool>> {
        Box::pin(async { Ok(false) })
    }

    fn supports_upload_image(&self) -> bool {
        false
    }

    fn upload_image<'a>(
        &'a self,
        _bytes: Vec<u8>,
        _name: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>> {
        Box::pin(async { Ok(None) })
    }

    fn supports_download_resource(&self) -> bool {
        false
    }

    fn download_resource<'a>(
        &'a self,
        _message_id: &'a str,
        _resource: &'a InboundResource,
    ) -> BoxFuture<'a, MangosteenResult<Vec<u8>>> {
        Box::pin(async {
            Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前渠道未启用附件下载",
            ))
        })
    }
}

pub type ProjectsResolver = Arc<dyn Fn() -> Vec<ChannelWorkspace> + Send + Sync>;
pub type DefaultWorkspaceResolver = Arc<dyn Fn() -> ChannelWorkspace + Send + Sync>;
pub type ModelsResolver = Arc<dyn Fn() -> Vec<ChannelModelOption> + Send + Sync>;
pub type TaskUrlBuilder = Arc<dyn Fn(&str, &str) -> Option<String> + Send + Sync>;
pub type TaskUpdatedCallback = Arc<dyn Fn(ChannelTaskUpdatedEvent) + Send + Sync>;
pub type FocusChangeCallback = Arc<dyn Fn() + Send + Sync>;

pub struct ChannelControllerDeps {
    pub general: ChannelWorkspace,
    pub projects: ProjectsResolver,
    pub default_workspace: Option<DefaultWorkspaceResolver>,
    pub list_models: Option<ModelsResolver>,
    pub backend: Arc<dyn ChannelWorkspaceBackend>,
    pub store: ChannelStore,
    pub transport: Arc<dyn ChannelTransport>,
    pub build_task_url: Option<TaskUrlBuilder>,
    pub progress_throttle_ms: Option<u64>,
    pub on_task_updated: TaskUpdatedCallback,
    pub on_focus_change: Option<FocusChangeCallback>,
}

struct AckBarrier {
    done: AtomicBool,
    notify: Notify,
}

impl AckBarrier {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            done: AtomicBool::new(false),
            notify: Notify::new(),
        })
    }

    fn release(&self) {
        self.done.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    async fn wait(&self) {
        if self.done.load(Ordering::Acquire) {
            return;
        }
        let notified = self.notify.notified();
        if self.done.load(Ordering::Acquire) {
            return;
        }
        notified.await;
    }
}

struct EscapeEntry {
    ref_item: TaskRef,
    text: String,
}

struct SuggestedDeliveryEntry {
    revision: u64,
    fingerprint: Option<String>,
    pr_body: String,
}

struct PreAckStage {
    stage_text: Option<String>,
    model_label: Option<String>,
    tool_count: usize,
}

struct ActiveProgressCard {
    message_id: String,
    ref_item: TaskRef,
    project_id: String,
    workspace_name: String,
    title: String,
    kind: ProgressCardKind,
    mode: Option<TaskInteractionMode>,
    code_root: Option<String>,
    note: Option<String>,
    model_label: Option<String>,
    started_at: i64,
    stage_text: String,
    tool_count: usize,
    last_patched_at: i64,
    dirty: bool,
    timer: Option<JoinHandle<()>>,
    patching: bool,
    patch_done: Option<Arc<AckBarrier>>,
    finalized: bool,
}

struct ControllerState {
    pending_acks: HashMap<String, Arc<AckBarrier>>,
    delivery_escape_texts: Vec<(String, EscapeEntry)>,
    latest_suggested_delivery: Vec<(String, SuggestedDeliveryEntry)>,
    failed_deliver_commit_messages: Vec<(String, String)>,
    in_flight_promotes: HashSet<String>,
    active_progress: HashMap<String, ActiveProgressCard>,
    active_checks_progress: HashMap<String, ActiveProgressCard>,
    creating_checks_progress: HashMap<String, Arc<AckBarrier>>,
    pre_ack_stages: HashMap<String, PreAckStage>,
    unsubscribe: Option<ChannelEventUnsubscribe>,
}

impl ControllerState {
    fn new() -> Self {
        Self {
            pending_acks: HashMap::new(),
            delivery_escape_texts: Vec::new(),
            latest_suggested_delivery: Vec::new(),
            failed_deliver_commit_messages: Vec::new(),
            in_flight_promotes: HashSet::new(),
            active_progress: HashMap::new(),
            active_checks_progress: HashMap::new(),
            creating_checks_progress: HashMap::new(),
            pre_ack_stages: HashMap::new(),
            unsubscribe: None,
        }
    }
}

struct ChannelControllerInner {
    general: ChannelWorkspace,
    projects: ProjectsResolver,
    default_workspace: Option<DefaultWorkspaceResolver>,
    list_models: Option<ModelsResolver>,
    backend: Arc<dyn ChannelWorkspaceBackend>,
    store: ChannelStore,
    transport: Arc<dyn ChannelTransport>,
    build_task_url: Option<TaskUrlBuilder>,
    progress_throttle_ms: u64,
    on_task_updated: TaskUpdatedCallback,
    on_focus_change: Option<FocusChangeCallback>,
    stopped: AtomicBool,
    focus_epoch: AtomicU64,
    inbound_lock: AsyncMutex<()>,
    state: StdMutex<ControllerState>,
}

/// Channel-agnostic remote console controller (Send + Sync + Clone).
#[derive(Clone)]
pub struct ChannelController {
    inner: Arc<ChannelControllerInner>,
}

fn last_message(
    state: Option<&TaskState>,
    predicate: impl Fn(&TaskMessage) -> bool,
) -> Option<&TaskMessage> {
    let messages = &state?.messages;
    messages.iter().rev().find(|m| predicate(m))
}

fn resolve_has_origin_remote(diff: Option<&TaskDiffResponse>) -> bool {
    let Some(diff) = diff else {
        return false;
    };
    diff.has_origin_remote
        .unwrap_or(diff.remote_provider.is_some())
}

fn is_task_id_format(value: &str) -> bool {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^task-[a-z0-9]{6,24}$").unwrap())
        .is_match(value)
}

fn is_all_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

fn map_target_checked_out_in(
    val: Option<TargetBranchCheckedOutIn>,
) -> Option<DeliverTargetCheckedOutIn> {
    val.map(|v| match v {
        TargetBranchCheckedOutIn::Main => DeliverTargetCheckedOutIn::Main,
        TargetBranchCheckedOutIn::OtherWorktree => DeliverTargetCheckedOutIn::OtherWorktree,
        TargetBranchCheckedOutIn::None => DeliverTargetCheckedOutIn::None,
    })
}

fn pr_state_str(state: PrState) -> &'static str {
    match state {
        PrState::Open => "open",
        PrState::Merged => "merged",
        PrState::Closed => "closed",
    }
}

fn ci_status_str(status: mgs_protocol::CiStatus) -> &'static str {
    match status {
        mgs_protocol::CiStatus::Pending => "pending",
        mgs_protocol::CiStatus::Success => "success",
        mgs_protocol::CiStatus::Failure => "failure",
        mgs_protocol::CiStatus::Neutral => "neutral",
    }
}

fn reasoning_effort_str(effort: ReasoningEffort) -> &'static str {
    match effort {
        ReasoningEffort::Minimal => "minimal",
        ReasoningEffort::Low => "low",
        ReasoningEffort::Medium => "medium",
        ReasoningEffort::High => "high",
        ReasoningEffort::Xhigh => "xhigh",
        ReasoningEffort::Max => "max",
        ReasoningEffort::Ultra => "ultra",
        ReasoningEffort::Auto => "auto",
    }
}

fn tool_category_str(cat: mgs_protocol::RunToolCategory) -> &'static str {
    match cat {
        mgs_protocol::RunToolCategory::Read => "read",
        mgs_protocol::RunToolCategory::Write => "write",
        mgs_protocol::RunToolCategory::Bash => "bash",
        mgs_protocol::RunToolCategory::Search => "search",
        mgs_protocol::RunToolCategory::Mcp => "mcp",
        mgs_protocol::RunToolCategory::MgsCli => "mgs_cli",
        mgs_protocol::RunToolCategory::Subagent => "subagent",
        mgs_protocol::RunToolCategory::Web => "web",
        mgs_protocol::RunToolCategory::Media => "media",
        mgs_protocol::RunToolCategory::Other => "other",
    }
}

fn is_review_prefix(prompt: &str) -> bool {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^/review(?:\s|$)").unwrap())
        .is_match(prompt)
}

fn is_plan_prefix(text: &str) -> bool {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^/plan(?:\s|$)").unwrap())
        .is_match(text)
}

fn is_auto_model_keyword(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "auto" | "default" | "reset" | "默认" | "自动"
    )
}

fn is_conflict_reason(reason: &str) -> bool {
    reason.contains("冲突") || reason.to_ascii_lowercase().contains("conflict")
}

fn is_main_dirty_reason(reason: &str) -> bool {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"主仓库工作区存在未提交改动|主仓库.*未提交|目标分支.*未提交|工作区存在.*未提交")
            .unwrap()
    })
    .is_match(reason)
}

fn random_escape_token() -> String {
    let mut bytes = [0u8; 6];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

impl ChannelController {
    pub fn new(deps: ChannelControllerDeps) -> Self {
        let controller = Self {
            inner: Arc::new(ChannelControllerInner {
                general: deps.general,
                projects: deps.projects,
                default_workspace: deps.default_workspace,
                list_models: deps.list_models,
                backend: deps.backend,
                store: deps.store,
                transport: deps.transport,
                build_task_url: deps.build_task_url,
                progress_throttle_ms: deps
                    .progress_throttle_ms
                    .unwrap_or(DEFAULT_PROGRESS_THROTTLE_MS),
                on_task_updated: deps.on_task_updated,
                on_focus_change: deps.on_focus_change,
                stopped: AtomicBool::new(false),
                focus_epoch: AtomicU64::new(0),
                inbound_lock: AsyncMutex::new(()),
                state: StdMutex::new(ControllerState::new()),
            }),
        };

        let weak = Arc::downgrade(&controller.inner);
        let unsub = controller.inner.backend.subscribe(Arc::new(move |event| {
            let Some(inner) = weak.upgrade() else {
                return;
            };
            let ctrl = ChannelController { inner };
            ctrl.on_backend_event(event);
        }));
        controller
            .inner
            .state
            .lock()
            .expect("controller state mutex poisoned")
            .unsubscribe = Some(unsub);

        controller
    }

    pub fn store(&self) -> &ChannelStore {
        &self.inner.store
    }

    /// Pushes an attention alert that does not come from backend run events (e.g. PR watcher).
    pub fn notify_attention(&self, event: ChannelAttentionEvent) {
        if self.inner.stopped.load(Ordering::Acquire) {
            return;
        }
        let ctrl = self.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                if let Err(err) = ctrl.push_attention(event).await {
                    tracing::warn!("[mangosteen] 渠道推送发送失败: {err}");
                }
            });
        }
    }

    /// Async version of `notify_attention` (handy for tests and awaiting delivery).
    pub async fn notify_attention_async(&self, event: ChannelAttentionEvent) {
        if self.inner.stopped.load(Ordering::Acquire) {
            return;
        }
        if let Err(err) = self.push_attention(event).await {
            tracing::warn!("[mangosteen] 渠道推送发送失败: {err}");
        }
    }

    /// Accepts an inbound message from the channel owner. Serialized via an async mutex
    /// so rapid messages share one focus instead of racing to create tasks.
    pub async fn accept(&self, msg: InboundMessage) {
        let trimmed = msg.text.trim().to_string();
        let has_resources = msg.resources.as_ref().is_some_and(|r| !r.is_empty());
        if self.inner.stopped.load(Ordering::Acquire) || (trimmed.is_empty() && !has_resources) {
            return;
        }
        let _guard = self.inner.inbound_lock.lock().await;
        if self.inner.stopped.load(Ordering::Acquire) {
            return;
        }
        let message_id = msg.message_id.clone();
        let normalized = InboundMessage {
            text: trimmed,
            ..msg
        };
        if let Err(err) = self.handle_inbound(normalized).await {
            let text = err.message;
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain(text),
                    &format!("{message_id}:error"),
                    None,
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
        }
    }

    pub fn stop(&self) {
        self.inner.stopped.store(true, Ordering::Release);
        let unsub = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            for (_, mut entry) in st.active_progress.drain() {
                if let Some(t) = entry.timer.take() {
                    t.abort();
                }
            }
            for (_, mut entry) in st.active_checks_progress.drain() {
                if let Some(t) = entry.timer.take() {
                    t.abort();
                }
            }
            st.pre_ack_stages.clear();
            st.unsubscribe.take()
        };
        if let Some(u) = unsub {
            u.unsubscribe();
        }
    }

    // -----------------------------------------------------------------------
    // Workspace & focus helpers
    // -----------------------------------------------------------------------

    fn workspaces(&self) -> Vec<ChannelWorkspace> {
        let mut all = vec![self.inner.general.clone()];
        all.extend((self.inner.projects)());
        all
    }

    fn workspace_of(&self, root: &str, node_id: Option<&str>) -> Option<ChannelWorkspace> {
        let target_node = normalize_task_ref_node_id(node_id);
        self.workspaces().into_iter().find(|ws| {
            normalize_task_ref_node_id(ws.node_id.as_deref()) == target_node && ws.root == root
        })
    }

    fn workspace_of_ref(&self, ref_item: &TaskRef) -> Option<ChannelWorkspace> {
        self.workspace_of(&ref_item.root, ref_item.node_id.as_deref())
    }

    fn workspace_by_id(&self, id: &str) -> Option<ChannelWorkspace> {
        self.workspaces().into_iter().find(|ws| ws.id == id)
    }

    fn is_general_workspace(&self, ws: Option<&ChannelWorkspace>) -> bool {
        let Some(ws) = ws else {
            return false;
        };
        ws.is_general == Some(true)
            || (ws.id == self.inner.general.id
                && normalize_task_ref_node_id(ws.node_id.as_deref()) == "local")
    }

    fn workspace_label(ws: &ChannelWorkspace) -> String {
        let node = normalize_task_ref_node_id(ws.node_id.as_deref());
        let base = if node != "local" {
            let label = ws
                .node_name
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or(node);
            format!("[{label}] {}", ws.name)
        } else {
            ws.name.clone()
        };
        if ws.online == Some(false) {
            format!("{base} (离线)")
        } else {
            base
        }
    }

    fn make_ref(ws: &ChannelWorkspace, task_id: &str) -> TaskRef {
        let node = normalize_task_ref_node_id(ws.node_id.as_deref());
        TaskRef {
            root: ws.root.clone(),
            task_id: task_id.to_string(),
            node_id: (node != "local").then(|| node.to_string()),
        }
    }

    fn offline_message(ws: &ChannelWorkspace) -> String {
        let name = ws
            .node_name
            .as_deref()
            .filter(|s| !s.is_empty())
            .or(ws.node_id.as_deref())
            .unwrap_or("远端节点");
        format!("设备「{name}」当前离线，开机重连后可继续操作。")
    }

    fn resolve_default_workspace(&self) -> ChannelWorkspace {
        if let Some(resolver) = self.inner.default_workspace.as_ref() {
            let candidate = resolver();
            if self
                .workspace_of(&candidate.root, candidate.node_id.as_deref())
                .is_some()
            {
                return candidate;
            }
        }
        self.inner.general.clone()
    }

    fn resolve_new_target_workspace(&self) -> ChannelWorkspace {
        let pending_id = self.inner.store.state_snapshot().pending_project_id;
        if let Some(pid) = pending_id {
            let target = self.workspace_by_id(&pid);
            self.inner.store.set_pending_project(None);
            self.inner.store.save();
            if let Some(ws) = target {
                return ws;
            }
        }
        self.resolve_default_workspace()
    }

    fn remember_escape_text(&self, ref_item: &TaskRef, text: &str) -> String {
        let token = random_escape_token();
        let mut st = self
            .inner
            .state
            .lock()
            .expect("controller state mutex poisoned");
        st.delivery_escape_texts.push((
            token.clone(),
            EscapeEntry {
                ref_item: ref_item.clone(),
                text: text.to_string(),
            },
        ));
        if st.delivery_escape_texts.len() > MAX_ESCAPE_CACHE {
            st.delivery_escape_texts.remove(0);
        }
        token
    }

    fn take_escape_text(&self, token: &str) -> Option<EscapeEntry> {
        let mut st = self
            .inner
            .state
            .lock()
            .expect("controller state mutex poisoned");
        let pos = st
            .delivery_escape_texts
            .iter()
            .position(|(k, _)| k == token)?;
        Some(st.delivery_escape_texts.remove(pos).1)
    }

    fn set_suggested_delivery(&self, key: String, entry: SuggestedDeliveryEntry) {
        let mut st = self
            .inner
            .state
            .lock()
            .expect("controller state mutex poisoned");
        if let Some(pos) = st
            .latest_suggested_delivery
            .iter()
            .position(|(k, _)| k == &key)
        {
            st.latest_suggested_delivery.remove(pos);
        }
        if st.latest_suggested_delivery.len() >= 64 {
            st.latest_suggested_delivery.remove(0);
        }
        st.latest_suggested_delivery.push((key, entry));
    }

    fn get_suggested_delivery(&self, key: &str) -> Option<(u64, Option<String>, String)> {
        let st = self
            .inner
            .state
            .lock()
            .expect("controller state mutex poisoned");
        st.latest_suggested_delivery
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, e)| (e.revision, e.fingerprint.clone(), e.pr_body.clone()))
    }

    fn set_failed_deliver_commit(&self, key: String, msg: String) {
        let mut st = self
            .inner
            .state
            .lock()
            .expect("controller state mutex poisoned");
        if let Some(pos) = st
            .failed_deliver_commit_messages
            .iter()
            .position(|(k, _)| k == &key)
        {
            st.failed_deliver_commit_messages.remove(pos);
        }
        if st.failed_deliver_commit_messages.len() >= 64 {
            st.failed_deliver_commit_messages.remove(0);
        }
        st.failed_deliver_commit_messages.push((key, msg));
    }

    fn get_failed_deliver_commit(&self, key: &str) -> Option<String> {
        let st = self
            .inner
            .state
            .lock()
            .expect("controller state mutex poisoned");
        st.failed_deliver_commit_messages
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, m)| m.clone())
    }

    fn delete_failed_deliver_commit(&self, key: &str) {
        let mut st = self
            .inner
            .state
            .lock()
            .expect("controller state mutex poisoned");
        st.failed_deliver_commit_messages.retain(|(k, _)| k != key);
    }

    async fn read_task_strict(&self, ref_item: &TaskRef) -> MangosteenResult<Option<TaskState>> {
        let Some(ws) = self.workspace_of_ref(ref_item) else {
            return Ok(None);
        };
        if ws.online == Some(false) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                Self::offline_message(&ws),
            ));
        }
        let state = self.inner.backend.read_task(&ws, &ref_item.task_id).await?;
        if let Some(st) = state.as_ref() {
            let snap = self.inner.store.state_snapshot();
            if same_task_ref(snap.focus.as_ref(), Some(ref_item))
                && snap.focus_title.as_deref() != Some(st.title.as_str())
            {
                self.inner
                    .store
                    .set_focus_title(ref_item, Some(st.title.as_str()));
                self.inner.store.save();
            }
        }
        Ok(state)
    }

    async fn read_task(&self, ref_item: &TaskRef) -> Option<TaskState> {
        self.read_task_strict(ref_item).await.ok().flatten()
    }

    fn task_index_of(&self, ref_item: &TaskRef) -> Option<usize> {
        let key = task_key(ref_item);
        let list = self.inner.store.state_snapshot().task_list;
        list.iter()
            .position(|item| task_key(item) == key)
            .map(|i| i + 1)
    }

    fn task_open_url(&self, ws: Option<&ChannelWorkspace>, task_id: &str) -> Option<String> {
        let ws = ws?;
        let builder = self.inner.build_task_url.as_ref()?;
        builder(&ws.id, task_id).filter(|u| !u.is_empty())
    }

    fn header(&self, ref_item: &TaskRef, state: Option<&TaskState>) -> String {
        let ws = self.workspace_of_ref(ref_item);
        let ws_name = ws
            .as_ref()
            .map(Self::workspace_label)
            .unwrap_or_else(|| "?".to_string());
        let title = state.map_or(ref_item.task_id.as_str(), |s| s.title.as_str());
        task_header(&ws_name, title, self.task_index_of(ref_item))
    }

    async fn summary_of(&self, ref_item: &TaskRef) -> Option<TaskSummary> {
        let ws = self.workspace_of_ref(ref_item)?;
        if ws.online == Some(false) {
            return None;
        }
        let list = self
            .inner
            .backend
            .list_tasks(
                &ws,
                ListTasksBackendOptions {
                    scope: Some(BackendListScope::All),
                    query: Some(ref_item.task_id.clone()),
                },
            )
            .await
            .ok()?;
        list.into_iter().find(|t| t.id == ref_item.task_id)
    }

    async fn send_message(
        &self,
        message: ChannelOutboundMessage,
        seed: &str,
        ref_item: Option<&TaskRef>,
        kind: OutboundKind,
        run_id: Option<String>,
        elicitation_id: Option<String>,
    ) -> MangosteenResult<Option<String>> {
        if self.inner.stopped.load(Ordering::Acquire) {
            return Ok(None);
        }
        let uuid: String = hex::encode(Sha256::digest(seed.as_bytes()))
            .chars()
            .take(36)
            .collect();
        let id = self.inner.transport.send(message, uuid).await?;
        if let (Some(msg_id), Some(r)) = (id.as_ref(), ref_item)
            && !self.inner.stopped.load(Ordering::Acquire)
        {
            let norm = normalize_task_ref_node_id(r.node_id.as_deref());
            self.inner.store.record_message(
                msg_id,
                MessageRef {
                    root: r.root.clone(),
                    task_id: r.task_id.clone(),
                    node_id: (norm != "local").then(|| norm.to_string()),
                    kind,
                    run_id,
                    elicitation_id,
                },
            );
            self.inner.store.save();
        }
        Ok(id)
    }

    async fn patch_or_send(
        &self,
        message_id: Option<&str>,
        message: ChannelOutboundMessage,
        fallback_seed: &str,
        ref_item: &TaskRef,
        kind: OutboundKind,
    ) {
        if self.inner.stopped.load(Ordering::Acquire) {
            return;
        }
        if let Some(mid) = message_id
            && self.inner.transport.supports_update_message()
            && self
                .inner
                .transport
                .update_message(mid, message.clone())
                .await
                .unwrap_or(false)
        {
            return;
        }
        let _ = self
            .send_message(message, fallback_seed, Some(ref_item), kind, None, None)
            .await;
    }

    fn focus(&self, ref_item: Option<&TaskRef>, title: Option<Option<&str>>) {
        self.inner.focus_epoch.fetch_add(1, Ordering::AcqRel);
        let before = self.inner.store.state_snapshot();
        self.inner.store.set_focus(ref_item, None, title);
        if ref_item.is_none() {
            self.inner.store.set_pending_project(None);
        }
        self.inner.store.save();
        let after = self.inner.store.state_snapshot();
        let changed = !same_task_ref(before.focus.as_ref(), after.focus.as_ref())
            || (title.is_some() && before.focus_title != after.focus_title);
        if changed && let Some(cb) = self.inner.on_focus_change.as_ref() {
            cb();
        }
    }

    fn pick_pending_project(&self, project_id: Option<&str>) {
        self.inner.focus_epoch.fetch_add(1, Ordering::AcqRel);
        let had_focus = self.inner.store.state_snapshot().focus.is_some();
        self.inner.store.set_pending_project(project_id);
        self.inner.store.save();
        if had_focus && let Some(cb) = self.inner.on_focus_change.as_ref() {
            cb();
        }
    }

    async fn resolve_task(&self, target: &str, project_id: Option<&str>) -> Option<TaskRef> {
        if is_all_digits(target) {
            let idx = target.parse::<usize>().ok()?;
            if idx == 0 {
                return None;
            }
            return self
                .inner
                .store
                .state_snapshot()
                .task_list
                .get(idx - 1)
                .cloned();
        }
        if !is_task_id_format(target) {
            return None;
        }
        if let Some(pid) = project_id {
            let ws = self.workspace_by_id(pid)?;
            if ws.online == Some(false) {
                return None;
            }
            return match self.inner.backend.read_task(&ws, target).await {
                Ok(Some(_)) => Some(Self::make_ref(&ws, target)),
                _ => None,
            };
        }
        for ws in self.workspaces() {
            if ws.online == Some(false) {
                continue;
            }
            if let Ok(items) = self
                .inner
                .backend
                .list_tasks(
                    &ws,
                    ListTasksBackendOptions {
                        scope: Some(BackendListScope::All),
                        query: Some(target.to_string()),
                    },
                )
                .await
                && items.iter().any(|t| t.id == target)
            {
                return Some(Self::make_ref(&ws, target));
            }
        }
        None
    }

    fn resolve_project(&self, token: &str) -> Option<ChannelWorkspace> {
        let all = self.workspaces();
        if is_all_digits(token) {
            let idx = token.parse::<usize>().ok()?;
            if idx == 0 {
                return None;
            }
            let id = self
                .inner
                .store
                .state_snapshot()
                .project_list
                .get(idx - 1)
                .cloned()?;
            return all.into_iter().find(|ws| ws.id == id);
        }
        let lower = token.to_lowercase();
        all.into_iter().find(|ws| {
            ws.id.to_lowercase() == lower
                || ws.name.to_lowercase() == lower
                || Self::workspace_label(ws).to_lowercase() == lower
        })
    }

    fn resolve_target_project_for_promote(&self, token: &str) -> Option<ChannelWorkspace> {
        if let Some(matched) = self.resolve_project(token) {
            return Some(matched);
        }
        if is_all_digits(token) && self.inner.store.state_snapshot().project_list.is_empty() {
            let idx = token.parse::<usize>().ok()?;
            if idx > 0 {
                return (self.inner.projects)().get(idx - 1).cloned();
            }
        }
        None
    }

    fn count_unique_task_attachments(state: &TaskState) -> usize {
        let mut ids = HashSet::new();
        for att in &state.attachments {
            ids.insert(att.id.as_str());
        }
        for msg in &state.messages {
            for att in msg.attachments.as_deref().unwrap_or(&[]) {
                ids.insert(att.id.as_str());
            }
        }
        ids.len()
    }

    async fn pending_elicitations_for_task(
        &self,
        ref_item: &TaskRef,
    ) -> Vec<PendingElicitationItem> {
        let Some(ws) = self.workspace_of_ref(ref_item) else {
            return Vec::new();
        };
        if ws.online == Some(false) {
            return Vec::new();
        }
        self.inner
            .backend
            .list_pending_elicitations(&ws)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|i| i.task_id == ref_item.task_id)
            .collect()
    }

    fn last_assistant_preview(state: Option<&TaskState>) -> Option<String> {
        let msg = last_message(state, |m| {
            matches!(
                m.role,
                TaskMessageRole::Assistant | TaskMessageRole::Reviewer
            ) && !m.text.trim().is_empty()
        })?;
        let text = sanitize_markdown_for_feishu(
            msg.text.trim(),
            state.and_then(|s| s.worktree.path.as_deref()),
        );
        if text.chars().count() > PREVIEW_CHARS {
            let head: String = text.chars().take(PREVIEW_CHARS).collect();
            Some(format!("{head}…"))
        } else {
            Some(text)
        }
    }

    // -----------------------------------------------------------------------
    // Model helpers
    // -----------------------------------------------------------------------

    fn format_model_target(target: Option<&ModelTarget>, scope: ModelSlotScope) -> String {
        match target {
            None => {
                if scope == ModelSlotScope::Review {
                    "自动异构推荐".to_string()
                } else {
                    "自动路由".to_string()
                }
            }
            Some(t) => {
                let eff = t
                    .reasoning_effort
                    .map(|e| format!(" ({})", reasoning_effort_str(e)))
                    .unwrap_or_default();
                format!("{} / {}{eff}", t.harness.as_str(), t.model)
            }
        }
    }

    fn active_model_node_id(&self) -> String {
        let snap = self.inner.store.state_snapshot();
        if let Some(f) = snap.focus.as_ref() {
            return normalize_task_ref_node_id(f.node_id.as_deref()).to_string();
        }
        if let Some(pid) = snap.pending_project_id.as_deref()
            && let Some(ws) = self.workspace_by_id(pid)
        {
            return normalize_task_ref_node_id(ws.node_id.as_deref()).to_string();
        }
        normalize_task_ref_node_id(self.resolve_default_workspace().node_id.as_deref()).to_string()
    }

    fn node_display_name(&self, node_id: &str) -> Option<String> {
        let norm = normalize_task_ref_node_id(Some(node_id));
        let has_remote_nodes = self
            .workspaces()
            .iter()
            .any(|ws| normalize_task_ref_node_id(ws.node_id.as_deref()) != "local");
        if !has_remote_nodes && norm == "local" {
            return None;
        }
        if let Some(name) = self.inner.backend.get_node_display_name(norm) {
            return Some(name);
        }
        let ws_name = self
            .workspaces()
            .into_iter()
            .find(|ws| normalize_task_ref_node_id(ws.node_id.as_deref()) == norm)
            .and_then(|ws| ws.node_name);
        Some(ws_name.unwrap_or_else(|| {
            if norm == "local" {
                "本机".to_string()
            } else {
                norm.to_string()
            }
        }))
    }

    fn available_models(&self, node_id: Option<&str>) -> Vec<ChannelModelOption> {
        let target_node = node_id
            .map(ToString::to_string)
            .unwrap_or_else(|| self.active_model_node_id());
        if let Some(list) = self.inner.backend.list_models_for_node(&target_node) {
            return list.into_iter().take(MODEL_LIST_LIMIT).collect();
        }
        self.inner
            .list_models
            .as_ref()
            .map(|f| f().into_iter().take(MODEL_LIST_LIMIT).collect())
            .unwrap_or_default()
    }

    fn has_model_catalog(&self, node_id: &str) -> bool {
        self.inner.list_models.is_some()
            || self.inner.backend.list_models_for_node(node_id).is_some()
    }

    fn get_model(&self, node_id: Option<&str>, scope: ModelSlotScope) -> Option<ModelTarget> {
        let target_node = node_id
            .map(ToString::to_string)
            .unwrap_or_else(|| self.active_model_node_id());
        match scope {
            ModelSlotScope::Review => self.inner.store.get_review_override(Some(&target_node)),
            ModelSlotScope::Lead => self.inner.store.get_runner_override(Some(&target_node)),
        }
    }

    fn set_model(
        &self,
        target: Option<&ModelTarget>,
        node_id: Option<&str>,
        scope: ModelSlotScope,
    ) {
        let target_node = node_id
            .map(ToString::to_string)
            .unwrap_or_else(|| self.active_model_node_id());
        match scope {
            ModelSlotScope::Review => self
                .inner
                .store
                .set_review_override(target, Some(&target_node)),
            ModelSlotScope::Lead => self
                .inner
                .store
                .set_runner_override(target, Some(&target_node)),
        }
        self.inner.store.save();
    }

    fn resolve_dispatch_model(
        &self,
        ws_node_id: &str,
        slot: ModelSlotScope,
        task_state: Option<&TaskState>,
    ) -> Option<ModelTarget> {
        let models = self.available_models(Some(ws_node_id));
        let has_catalog = self.has_model_catalog(ws_node_id);
        let validate_slot = |scope: ModelSlotScope| -> Option<ModelTarget> {
            let mut target = self.get_model(Some(ws_node_id), scope);
            if let Some(ref t) = target
                && has_catalog
                && !models.is_empty()
                && !models
                    .iter()
                    .any(|m| m.harness == t.harness && m.model == t.model)
            {
                self.set_model(None, Some(ws_node_id), scope);
                target = None;
            }
            target
        };

        if slot == ModelSlotScope::Lead {
            return validate_slot(ModelSlotScope::Lead);
        }

        if let Some(explicit_review) = validate_slot(ModelSlotScope::Review) {
            return Some(explicit_review);
        }

        let lead_override = validate_slot(ModelSlotScope::Lead);
        let last_lead_harness = task_state.and_then(|st| {
            st.runs
                .iter()
                .rev()
                .find(|r| matches!(r.action, AgentAction::Turn | AgentAction::Plan))
                .map(|r| r.harness.as_str())
        });
        let lead_harness = lead_override
            .as_ref()
            .map(|t| t.harness.as_str())
            .or(last_lead_harness);
        if let Some(lh) = lead_harness
            && !models.is_empty()
            && let Some(hetero) = models.iter().find(|m| m.harness.as_str() != lh)
        {
            return Some(ModelTarget {
                harness: hetero.harness,
                model: hetero.model.clone(),
                reasoning_effort: if hetero.effort_locked == Some(true) {
                    None
                } else {
                    hetero.default_effort
                },
            });
        }
        lead_override
    }

    fn resolve_model_query(
        &self,
        query: &str,
        node_id: Option<&str>,
    ) -> Option<ChannelModelOption> {
        let models = self.available_models(node_id);
        let trimmed = query.trim();
        if is_all_digits(trimmed) {
            let idx = trimmed.parse::<usize>().ok()?;
            return (idx > 0).then(|| models.get(idx - 1).cloned()).flatten();
        }
        let lower = trimmed.to_lowercase();
        models
            .iter()
            .find(|m| {
                format!("{}/{}", m.harness.as_str(), m.model).to_lowercase() == lower
                    || m.model.to_lowercase() == lower
            })
            .or_else(|| models.iter().find(|m| m.label.to_lowercase() == lower))
            .or_else(|| {
                models.iter().find(|m| {
                    m.model.to_lowercase().contains(&lower)
                        || m.label.to_lowercase().contains(&lower)
                })
            })
            .cloned()
    }

    // -----------------------------------------------------------------------
    // Card view builders
    // -----------------------------------------------------------------------

    async fn build_tasks_view(&self) -> ChannelOutboundMessage {
        let current = self.inner.store.state_snapshot().focus;
        let all_ws: Vec<ChannelWorkspace> = self
            .workspaces()
            .into_iter()
            .filter(|ws| ws.online != Some(false))
            .collect();

        let mut combined: Vec<(TaskSummary, ChannelWorkspace)> = Vec::new();
        for ws in all_ws {
            if let Ok(items) = self
                .inner
                .backend
                .list_tasks(&ws, ListTasksBackendOptions::default())
                .await
            {
                for task in items {
                    combined.push((task, ws.clone()));
                }
            }
        }
        combined.sort_by_key(|a| std::cmp::Reverse(a.0.updated_at));
        combined.truncate(LIST_LIMIT);

        let task_refs: Vec<TaskRef> = combined
            .iter()
            .map(|(task, ws)| Self::make_ref(ws, &task.id))
            .collect();
        self.inner.store.set_task_list(task_refs);
        self.inner.store.save();

        let items: Vec<TasksCardItem> = combined
            .iter()
            .enumerate()
            .map(|(i, (task, ws))| {
                let r = Self::make_ref(ws, &task.id);
                TasksCardItem {
                    index: i + 1,
                    project_id: ws.id.clone(),
                    task_id: task.id.clone(),
                    workspace_name: Self::workspace_label(ws),
                    title: task.title.clone(),
                    status: task.derived_status,
                    mode: task.mode,
                    is_running: task.is_running,
                    is_focus: same_task_ref(current.as_ref(), Some(&r)),
                }
            })
            .collect();

        let text = if items.is_empty() {
            "没有开放任务。直接发消息即可新建对话。".to_string()
        } else {
            let lines: Vec<String> = items
                .iter()
                .map(|item| {
                    let star = if item.is_focus { "★ " } else { "" };
                    let mode_tag = if item.mode == Some(TaskInteractionMode::Plan) {
                        " · Plan"
                    } else {
                        ""
                    };
                    format!(
                        "{star}{}. [{}] {} · {}{mode_tag}",
                        item.index,
                        item.workspace_name,
                        item.title,
                        status_label(item.status)
                    )
                })
                .collect();
            format!("{}\n\n用法：/use 编号 切换当前任务", lines.join("\n"))
        };

        ChannelOutboundMessage::with_card(
            text,
            ChannelCardPayload::Tasks(TasksCardPayload { items }),
        )
    }

    fn build_projects_view(&self) -> ChannelOutboundMessage {
        let all = self.workspaces();
        let def = self.resolve_default_workspace();
        let project_ids: Vec<String> = all.iter().map(|ws| ws.id.clone()).collect();
        self.inner.store.set_project_list(project_ids);
        self.inner.store.save();

        let items: Vec<ProjectsCardItem> = all
            .iter()
            .enumerate()
            .map(|(i, ws)| ProjectsCardItem {
                index: i + 1,
                id: ws.id.clone(),
                name: Self::workspace_label(ws),
                is_general: self.is_general_workspace(Some(ws)),
                is_default: ws.id == def.id
                    && normalize_task_ref_node_id(ws.node_id.as_deref())
                        == normalize_task_ref_node_id(def.node_id.as_deref()),
            })
            .collect();
        let lines: Vec<String> = items
            .iter()
            .map(|ws| {
                format!(
                    "{}. {}（{}）{}",
                    ws.index,
                    ws.name,
                    ws.id,
                    if ws.is_default { " [默认]" } else { "" }
                )
            })
            .collect();
        let text = format!("{}\n\n用法：/new 编号 需求", lines.join("\n"));
        let pending_project_id = self.inner.store.state_snapshot().pending_project_id;
        ChannelOutboundMessage::with_card(
            text,
            ChannelCardPayload::Projects(ProjectsCardPayload {
                pending_project_id,
                items,
            }),
        )
    }

    fn build_models_view(
        &self,
        node_id: Option<&str>,
        scope: ModelSlotScope,
    ) -> ChannelOutboundMessage {
        let target_node = node_id
            .map(ToString::to_string)
            .unwrap_or_else(|| self.active_model_node_id());
        let models = self.available_models(Some(&target_node));
        let lead_current = self.get_model(Some(&target_node), ModelSlotScope::Lead);
        let review_current = self.get_model(Some(&target_node), ModelSlotScope::Review);
        let current = if scope == ModelSlotScope::Review {
            review_current.clone()
        } else {
            lead_current.clone()
        };
        let node_name = self.node_display_name(&target_node);
        let items: Vec<ModelsCardItem> = models
            .into_iter()
            .enumerate()
            .map(|(i, item)| ModelsCardItem {
                index: i + 1,
                harness: item.harness,
                harness_label: item.harness_label,
                model: item.model,
                label: item.label,
                supported_efforts: item.supported_efforts,
                default_effort: item.default_effort,
                effort_locked: item.effort_locked,
            })
            .collect();

        let scope_title = if scope == ModelSlotScope::Review {
            "审查模型"
        } else {
            "主程模型"
        };
        let mut lines = Vec::new();
        if let Some(nn) = node_name.as_deref() {
            lines.push(format!("目标节点：{nn}"));
        }
        lines.push(format!(
            "当前{scope_title}：{}",
            Self::format_model_target(current.as_ref(), scope)
        ));
        lines.push(format!(
            "（主程：{} ｜ 审查：{}）",
            Self::format_model_target(lead_current.as_ref(), ModelSlotScope::Lead),
            Self::format_model_target(review_current.as_ref(), ModelSlotScope::Review),
        ));
        if items.is_empty() {
            lines.push("当前没有可用模型，请在 MGS 设置页检查 CLI 与模型配置。".to_string());
        } else {
            for item in &items {
                let mark = if current
                    .as_ref()
                    .is_some_and(|c| c.harness == item.harness && c.model == item.model)
                {
                    "★ "
                } else {
                    ""
                };
                lines.push(format!(
                    "{mark}{}. [{}] {}",
                    item.index, item.harness_label, item.model
                ));
            }
        }
        lines.push(String::new());
        lines.push(if scope == ModelSlotScope::Review {
            "用法：/model review 编号 或 /model review auto 恢复自动异构".to_string()
        } else {
            "用法：/model 编号（设主程）｜ /model review 编号（设审查）｜ /model auto".to_string()
        });

        ChannelOutboundMessage::with_card(
            lines.join("\n"),
            ChannelCardPayload::Models(ModelsCardPayload {
                node_id: Some(target_node),
                node_name,
                scope: Some(scope),
                current,
                lead_current: Some(lead_current),
                review_current: Some(review_current),
                items,
            }),
        )
    }

    async fn build_status_view(
        &self,
        ref_item: &TaskRef,
        heading: Option<&str>,
        include_preview: bool,
    ) -> ChannelOutboundMessage {
        let ws = self.workspace_of_ref(ref_item);
        let state = self.read_task(ref_item).await;
        let summary = self.summary_of(ref_item).await;
        let pending = self.pending_elicitations_for_task(ref_item).await.len();
        let plan_md = match ws.as_ref() {
            Some(w) if w.online != Some(false) => self
                .inner
                .backend
                .read_task_plan(w, &ref_item.task_id)
                .await
                .ok()
                .flatten(),
            _ => None,
        };
        let status = summary
            .as_ref()
            .map(|s| s.derived_status)
            .unwrap_or_else(|| {
                if state
                    .as_ref()
                    .is_some_and(|s| s.status == TaskStatus::Closed)
                {
                    TaskDerivedStatus::Closed
                } else {
                    TaskDerivedStatus::Idle
                }
            });
        let is_running = summary.as_ref().is_some_and(|s| s.is_running);
        let is_focus = same_task_ref(
            self.inner.store.state_snapshot().focus.as_ref(),
            Some(ref_item),
        );
        let preview = if include_preview {
            Self::last_assistant_preview(state.as_ref())
        } else {
            None
        };
        let node_id = normalize_task_ref_node_id(ref_item.node_id.as_deref());
        let model_label = Self::format_model_target(
            self.get_model(Some(node_id), ModelSlotScope::Lead).as_ref(),
            ModelSlotScope::Lead,
        );
        let review_model_label = Self::format_model_target(
            self.get_model(Some(node_id), ModelSlotScope::Review)
                .as_ref(),
            ModelSlotScope::Review,
        );
        let open_url = self.task_open_url(ws.as_ref(), &ref_item.task_id);
        let mode = state
            .as_ref()
            .map(|s| s.mode)
            .unwrap_or(TaskInteractionMode::Auto);
        let is_general = self.is_general_workspace(ws.as_ref());
        let queued_count = state.as_ref().map_or(0, |s| s.queued_turns.len());

        let mut lines = Vec::new();
        if let Some(h) = heading {
            lines.push(h.to_string());
        }
        lines.push(self.header(ref_item, state.as_ref()));
        lines.push(format!(
            "状态：{}{}",
            status_label(status),
            if mode == TaskInteractionMode::Plan {
                " · Plan 只读模式"
            } else {
                ""
            }
        ));
        lines.push(format!("主程模型：{model_label}"));
        if !is_general {
            lines.push(format!("审查模型：{review_model_label}"));
        }
        if queued_count > 0 {
            lines.push(format!("排队：{queued_count} 条"));
        }
        if pending > 0 {
            lines.push(format!("等待你回答：{pending} 个问题"));
        }
        if let Some(p) = preview.as_deref() {
            lines.push(format!("最近回复：{p}"));
        }

        ChannelOutboundMessage::with_card(
            lines.join("\n"),
            ChannelCardPayload::Status(StatusCardPayload {
                project_id: ws
                    .as_ref()
                    .map(|w| w.id.clone())
                    .unwrap_or_else(|| self.inner.general.id.clone()),
                workspace_name: ws
                    .as_ref()
                    .map(Self::workspace_label)
                    .unwrap_or_else(|| "?".to_string()),
                task_id: ref_item.task_id.clone(),
                title: state
                    .as_ref()
                    .map(|s| s.title.clone())
                    .unwrap_or_else(|| ref_item.task_id.clone()),
                index: self.task_index_of(ref_item),
                status,
                mode: Some(mode),
                is_general: Some(is_general),
                has_plan: Some(plan_md.as_deref().is_some_and(|p| !p.trim().is_empty())),
                is_running,
                queued_count,
                pending_elicitations: pending,
                is_focus,
                model_label: Some(model_label),
                review_model_label: (!is_general).then_some(review_model_label),
                preview,
                heading: heading.map(ToString::to_string),
                open_url,
            }),
        )
    }

    async fn build_diff_view(
        &self,
        ref_item: &TaskRef,
    ) -> MangosteenResult<ChannelOutboundMessage> {
        let ws = self
            .workspace_of_ref(ref_item)
            .ok_or_else(|| MangosteenError::new(MangosteenErrorCode::NotFound, "找不到目标项目"))?;
        if ws.online == Some(false) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                Self::offline_message(&ws),
            ));
        }
        let state = self.read_task(ref_item).await;
        let diff = self
            .inner
            .backend
            .get_task_diff(&ws, &ref_item.task_id)
            .await?;
        let all_files = &diff.observation.files;
        let shown: Vec<DiffCardFileItem> = all_files
            .iter()
            .take(DIFF_FILES_LIMIT)
            .map(|f| DiffCardFileItem {
                path: f.path.clone(),
                status: f.status.clone(),
                additions: f.additions.unwrap_or(0),
                deletions: f.deletions.unwrap_or(0),
            })
            .collect();
        let truncated_count = all_files.len().saturating_sub(shown.len());
        let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);

        let mut lines = vec![self.header(ref_item, state.as_ref())];
        if let Some(branch) = diff.branch.as_deref() {
            let base = diff
                .base_branch
                .as_deref()
                .map(|b| format!(" ← {b}"))
                .unwrap_or_default();
            lines.push(format!("分支：{branch}{base}"));
        }
        lines.push(format!(
            "变更统计：{} 个文件 · +{} -{}",
            diff.diff_stats.files_changed, diff.diff_stats.additions, diff.diff_stats.deletions
        ));
        if shown.is_empty() {
            lines.push("当前工作区暂无代码变更。".to_string());
        } else {
            for f in &shown {
                let st = if f.status.is_empty() { "M" } else { &f.status };
                lines.push(format!(
                    "- [{st}] {} (+{} -{})",
                    f.path, f.additions, f.deletions
                ));
            }
        }
        if truncated_count > 0 {
            lines.push(format!(
                "… 另有 {truncated_count} 个变更文件，请在 MGS 查看完整 Diff"
            ));
        }

        Ok(ChannelOutboundMessage::with_card(
            lines.join("\n"),
            ChannelCardPayload::Diff(DiffCardPayload {
                project_id: ws.id.clone(),
                workspace_name: Self::workspace_label(&ws),
                task_id: ref_item.task_id.clone(),
                title: state
                    .as_ref()
                    .map(|s| s.title.clone())
                    .unwrap_or_else(|| ref_item.task_id.clone()),
                index: self.task_index_of(ref_item),
                branch: diff.branch,
                base_branch: diff.base_branch,
                files_changed: diff.diff_stats.files_changed,
                additions: diff.diff_stats.additions,
                deletions: diff.diff_stats.deletions,
                files: shown,
                truncated_count: (truncated_count > 0).then_some(truncated_count),
                open_url,
            }),
        ))
    }

    async fn build_plan_view(
        &self,
        ref_item: &TaskRef,
        heading: Option<&str>,
        note: Option<&str>,
        model_label: Option<&str>,
        plan_markdown_override: Option<Option<String>>,
    ) -> ChannelOutboundMessage {
        let ws = self.workspace_of_ref(ref_item);
        let state = self.read_task(ref_item).await;
        let raw_plan = match plan_markdown_override {
            Some(explicit) => explicit,
            None => match ws.as_ref() {
                Some(w) if w.online != Some(false) => self
                    .inner
                    .backend
                    .read_task_plan(w, &ref_item.task_id)
                    .await
                    .ok()
                    .flatten(),
                _ => None,
            },
        };
        let sanitized = raw_plan
            .as_deref()
            .map(|p| {
                sanitize_markdown_for_feishu(
                    p.trim(),
                    state.as_ref().and_then(|s| s.worktree.path.as_deref()),
                )
            })
            .unwrap_or_default();
        let has_plan = !sanitized.is_empty();
        let total_chars = sanitized.chars().count();
        let truncated = total_chars > PLAN_INLINE_LIMIT;
        let body = if truncated {
            let prefix: String = sanitized.chars().take(PLAN_PREVIEW_LIMIT).collect();
            format!("{}\n…", prefix.trim_end())
        } else {
            sanitized.clone()
        };
        let outline = if truncated {
            let items = extract_markdown_outline(&sanitized, 12);
            (!items.is_empty()).then_some(items)
        } else {
            None
        };
        let mode = state
            .as_ref()
            .map(|s| s.mode)
            .unwrap_or(TaskInteractionMode::Auto);
        let open_url = self.task_open_url(ws.as_ref(), &ref_item.task_id);
        let is_general = self.is_general_workspace(ws.as_ref());

        let mut lines = vec![self.header(ref_item, state.as_ref())];
        lines.push(
            heading
                .unwrap_or(if mode == TaskInteractionMode::Plan {
                    "技术方案 · Plan 只读模式"
                } else {
                    "当前技术方案"
                })
                .to_string(),
        );
        if let Some(n) = note {
            lines.push(n.to_string());
        }
        lines.push(if has_plan {
            truncate_body(&sanitized, MAX_REPLY_CHARS)
        } else {
            "当前暂无 plan.md 方案文档。".to_string()
        });

        ChannelOutboundMessage::with_card(
            lines.join("\n"),
            ChannelCardPayload::Plan(PlanCardPayload {
                project_id: ws
                    .as_ref()
                    .map(|w| w.id.clone())
                    .unwrap_or_else(|| self.inner.general.id.clone()),
                workspace_name: ws
                    .as_ref()
                    .map(Self::workspace_label)
                    .unwrap_or_else(|| "?".to_string()),
                task_id: ref_item.task_id.clone(),
                title: state
                    .as_ref()
                    .map(|s| s.title.clone())
                    .unwrap_or_else(|| ref_item.task_id.clone()),
                index: self.task_index_of(ref_item),
                heading: heading.map(ToString::to_string),
                mode,
                is_general: Some(is_general),
                has_plan,
                model_label: model_label.map(ToString::to_string),
                note: note.map(ToString::to_string),
                body,
                outline,
                truncated: truncated.then_some(true),
                total_chars: truncated.then_some(total_chars),
                open_url,
            }),
        )
    }

    fn format_deliver_signals(
        state: Option<&TaskState>,
        diff: &TaskDiffResponse,
    ) -> (Option<String>, Option<String>) {
        let fingerprint = diff.observation.fingerprint.as_deref();
        let checks_summary = state.and_then(|s| s.latest_checks.as_ref()).map(|checks| {
            let stale = fingerprint.is_some_and(|fp| checks.code_tree_hash.as_deref() != Some(fp));
            let stale_tag = if stale { "（已过期）" } else { "" };
            let passed_or_skipped = checks
                .results
                .iter()
                .filter(|r| r.passed || r.skipped == Some(true))
                .count();
            let verified = checks
                .results
                .iter()
                .filter(|r| r.passed && r.skipped != Some(true) && r.cancelled != Some(true))
                .count();
            let total = checks.results.len();
            if checks.all_passed {
                if checks.partial == Some(true) {
                    let applicable = checks.applicable_count.unwrap_or(total as u64);
                    format!("◐ 已验证 {verified}/{applicable}{stale_tag}")
                } else {
                    format!("✓ {passed_or_skipped}/{total} 通过{stale_tag}")
                }
            } else {
                format!("✗ 存在失败项（{passed_or_skipped}/{total} 通过）{stale_tag}")
            }
        });

        let tip = diff
            .current_base_branch_head
            .as_ref()
            .and_then(|o| o.as_deref());
        let baseline = Some(diff.base_head.as_deref());
        let review = state.and_then(|s| select_review(s, fingerprint, tip, baseline));
        let mut review_summary = review.map(|r| {
            let stale =
                fingerprint.is_some_and(|fp| r.reviewed_code_tree_hash.as_deref() != Some(fp));
            let stale_tag = if stale { "（已过期）" } else { "" };
            let label = match r.verdict {
                mgs_protocol::ReviewVerdict::Pass => "✓ 通过",
                mgs_protocol::ReviewVerdict::Block => "⛔ 阻塞项",
                mgs_protocol::ReviewVerdict::Concern => "⚠️ 关注项",
            };
            format!("{label}{stale_tag}")
        });
        if review_summary.is_none()
            && state.is_some_and(|s| {
                s.messages.iter().any(|m| {
                    m.review_report
                        .as_ref()
                        .and_then(|r| r.evidence.as_ref())
                        .is_some()
                })
            })
        {
            review_summary = Some("待核实".to_string());
        }
        (checks_summary, review_summary)
    }

    async fn build_deliver_view(
        &self,
        ref_item: &TaskRef,
        requested_mode: Option<DeliverCardMode>,
        commit_message_override: Option<&str>,
        suggested_by_ai: bool,
        natural_intent_hint: Option<&str>,
        escape_token: Option<&str>,
    ) -> MangosteenResult<ChannelOutboundMessage> {
        let ws = self
            .workspace_of_ref(ref_item)
            .ok_or_else(|| MangosteenError::new(MangosteenErrorCode::NotFound, "找不到目标项目"))?;
        if ws.online == Some(false) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                Self::offline_message(&ws),
            ));
        }
        if self.is_general_workspace(Some(&ws)) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "通用会话未绑定代码仓库，不支持交付操作",
            ));
        }
        let state = self
            .read_task(ref_item)
            .await
            .ok_or_else(|| MangosteenError::new(MangosteenErrorCode::NotFound, "找不到该任务"))?;
        let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);

        let is_open_staged_branch_commit = state
            .delivery
            .as_ref()
            .is_some_and(|d| d.mode == TaskDeliveryMode::BranchCommit)
            && state.status != TaskStatus::Closed
            && state.worktree.enabled
            && state.worktree.path.is_some();
        let mut prefetched_diff: Option<TaskDiffResponse> = None;
        let mut has_new_worktree_changes = false;
        if is_open_staged_branch_commit
            && let Ok(diff) = self
                .inner
                .backend
                .get_task_diff(&ws, &ref_item.task_id)
                .await
        {
            has_new_worktree_changes = diff.is_worktree
                && (diff.diff_stats.files_changed > 0
                    || diff.diff_stats.additions > 0
                    || diff.diff_stats.deletions > 0);
            prefetched_diff = Some(diff);
        }

        if let Some(d) = state.delivery.as_ref()
            && (d.mode == TaskDeliveryMode::LocalMerge
                || (d.mode == TaskDeliveryMode::BranchCommit
                    && (state.status == TaskStatus::Closed
                        || state.worktree.path.is_none()
                        || !has_new_worktree_changes)))
        {
            let is_branch_commit = d.mode == TaskDeliveryMode::BranchCommit;
            let target_branch = d
                .target_branch
                .clone()
                .or_else(|| {
                    if is_branch_commit {
                        state.worktree.branch.clone()
                    } else {
                        state.worktree.base_branch.clone()
                    }
                })
                .unwrap_or_else(|| "main".to_string());
            let card_mode = if is_branch_commit {
                DeliverCardMode::Commit
            } else {
                DeliverCardMode::Merge
            };
            let remote_name = d.push_remote.as_deref().unwrap_or("origin");
            let diff = match prefetched_diff {
                Some(diff) => Some(diff),
                None => self
                    .inner
                    .backend
                    .get_task_diff(&ws, &ref_item.task_id)
                    .await
                    .ok(),
            };
            let has_origin = resolve_has_origin_remote(diff.as_ref());
            let worktree_kept = state.worktree.enabled && state.worktree.path.is_some();
            let short_hash = d.short_hash.as_deref().unwrap_or("");
            let additions = diff.as_ref().map_or(0, |df| df.diff_stats.additions);
            let deletions = diff.as_ref().map_or(0, |df| df.diff_stats.deletions);

            if d.pushed_to_remote == Some(true) {
                let msg = if is_branch_commit {
                    format!(
                        "✅ 已提交到分支 `{target_branch}`（`{short_hash}`）并推送至 `{remote_name}`{}。",
                        if worktree_kept {
                            "，Worktree 已保留"
                        } else {
                            ""
                        }
                    )
                } else {
                    format!(
                        "✅ 已合入 `{target_branch}`（`{short_hash}`）并推送至 `{remote_name}`。"
                    )
                };
                return Ok(ChannelOutboundMessage::with_card(
                    format!("{}\n{msg}", self.header(ref_item, Some(&state))),
                    ChannelCardPayload::Deliver(DeliverCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: ref_item.task_id.clone(),
                        title: state.title.clone(),
                        index: self.task_index_of(ref_item),
                        phase: DeliverCardPhase::Succeeded,
                        mode: card_mode,
                        branch_mode: state.worktree.branch_mode,
                        branch: state.worktree.branch.clone(),
                        base_branch: d
                            .target_branch
                            .clone()
                            .or_else(|| state.worktree.base_branch.clone()),
                        target_branch: Some(target_branch),
                        target_branch_checked_out_in: None,
                        files_changed: d.files_count.unwrap_or(0),
                        additions,
                        deletions,
                        behind_commits: None,
                        main_dirty: None,
                        main_dirty_files_count: None,
                        target_worktree_dirty: None,
                        target_worktree_dirty_files_count: None,
                        has_origin_remote: None,
                        remote_provider: None,
                        remote_repo: None,
                        checks_summary: None,
                        review_summary: None,
                        commit_message: d
                            .commit_message
                            .clone()
                            .unwrap_or_else(|| state.title.clone()),
                        commit_hash: d.commit_hash.clone(),
                        suggested_by_ai: None,
                        existing_pr: None,
                        natural_intent_hint: None,
                        escape_token: None,
                        submitting_title: None,
                        status_message: Some(msg),
                        can_push_after_merge: None,
                        can_sync_pr: None,
                        conflict_detected: None,
                        main_dirty_detected: None,
                        pr_url: None,
                        open_url,
                    }),
                ));
            }
            if d.pushed_to_remote == Some(false)
                && let Some(push_err) = d.push_error.as_deref()
            {
                let msg = if is_branch_commit {
                    format!(
                        "⚠️ 已提交到本地分支 `{target_branch}`（`{short_hash}`），但推送到 `{remote_name}` 失败：{push_err}"
                    )
                } else {
                    format!(
                        "⚠️ 已合入本地 `{target_branch}`（`{short_hash}`），但推送到 `{remote_name}` 失败：{push_err}"
                    )
                };
                return Ok(ChannelOutboundMessage::with_card(
                    format!("{}\n{msg}", self.header(ref_item, Some(&state))),
                    ChannelCardPayload::Deliver(DeliverCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: ref_item.task_id.clone(),
                        title: state.title.clone(),
                        index: self.task_index_of(ref_item),
                        phase: DeliverCardPhase::PartialPushFailed,
                        mode: card_mode,
                        branch_mode: state.worktree.branch_mode,
                        branch: state.worktree.branch.clone(),
                        base_branch: d
                            .target_branch
                            .clone()
                            .or_else(|| state.worktree.base_branch.clone()),
                        target_branch: Some(target_branch),
                        target_branch_checked_out_in: None,
                        files_changed: d.files_count.unwrap_or(0),
                        additions,
                        deletions,
                        behind_commits: None,
                        main_dirty: None,
                        main_dirty_files_count: None,
                        target_worktree_dirty: None,
                        target_worktree_dirty_files_count: None,
                        has_origin_remote: Some(true),
                        remote_provider: None,
                        remote_repo: None,
                        checks_summary: None,
                        review_summary: None,
                        commit_message: d
                            .commit_message
                            .clone()
                            .unwrap_or_else(|| state.title.clone()),
                        commit_hash: d.commit_hash.clone(),
                        suggested_by_ai: None,
                        existing_pr: None,
                        natural_intent_hint: None,
                        escape_token: None,
                        submitting_title: None,
                        status_message: Some(msg),
                        can_push_after_merge: None,
                        can_sync_pr: None,
                        conflict_detected: None,
                        main_dirty_detected: None,
                        pr_url: None,
                        open_url,
                    }),
                ));
            }
            let msg = if is_branch_commit {
                format!(
                    "✅ 已提交到本地分支 `{target_branch}`（`{short_hash}`），{}。",
                    if worktree_kept {
                        "Worktree 已保留"
                    } else {
                        "Worktree 已释放"
                    }
                )
            } else {
                format!("✅ 已合入本地 `{target_branch}`（`{short_hash}`），Worktree 已清理。")
            };
            return Ok(ChannelOutboundMessage::with_card(
                format!("{}\n{msg}", self.header(ref_item, Some(&state))),
                ChannelCardPayload::Deliver(DeliverCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: state.title.clone(),
                    index: self.task_index_of(ref_item),
                    phase: DeliverCardPhase::Succeeded,
                    mode: card_mode,
                    branch_mode: state.worktree.branch_mode,
                    branch: state.worktree.branch.clone(),
                    base_branch: d
                        .target_branch
                        .clone()
                        .or_else(|| state.worktree.base_branch.clone()),
                    target_branch: Some(target_branch),
                    target_branch_checked_out_in: None,
                    files_changed: d.files_count.unwrap_or(0),
                    additions,
                    deletions,
                    behind_commits: None,
                    main_dirty: None,
                    main_dirty_files_count: None,
                    target_worktree_dirty: None,
                    target_worktree_dirty_files_count: None,
                    has_origin_remote: Some(has_origin),
                    remote_provider: None,
                    remote_repo: None,
                    checks_summary: None,
                    review_summary: None,
                    commit_message: d
                        .commit_message
                        .clone()
                        .unwrap_or_else(|| state.title.clone()),
                    commit_hash: d.commit_hash.clone(),
                    suggested_by_ai: None,
                    existing_pr: None,
                    natural_intent_hint: None,
                    escape_token: None,
                    submitting_title: None,
                    status_message: Some(msg),
                    can_push_after_merge: Some(has_origin),
                    can_sync_pr: None,
                    conflict_detected: None,
                    main_dirty_detected: None,
                    pr_url: None,
                    open_url,
                }),
            ));
        }

        if let Some(pr) = state.delivery.as_ref().and_then(|d| d.pr.as_ref())
            && pr.state == PrState::Merged
        {
            let diff = self
                .inner
                .backend
                .get_task_diff(&ws, &ref_item.task_id)
                .await
                .ok();
            let msg = format!("✅ PR #{} 已合并：{}\n{}", pr.number, pr.title, pr.url);
            return Ok(ChannelOutboundMessage::with_card(
                format!("{}\n{msg}", self.header(ref_item, Some(&state))),
                ChannelCardPayload::Deliver(DeliverCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: state.title.clone(),
                    index: self.task_index_of(ref_item),
                    phase: DeliverCardPhase::Succeeded,
                    mode: DeliverCardMode::Pr,
                    branch_mode: None,
                    branch: Some(pr.head_branch.clone()),
                    base_branch: Some(pr.base_branch.clone()),
                    target_branch: None,
                    target_branch_checked_out_in: None,
                    files_changed: state
                        .delivery
                        .as_ref()
                        .and_then(|d| d.files_count)
                        .or_else(|| diff.as_ref().map(|df| df.diff_stats.files_changed))
                        .unwrap_or(0),
                    additions: diff.as_ref().map_or(0, |df| df.diff_stats.additions),
                    deletions: diff.as_ref().map_or(0, |df| df.diff_stats.deletions),
                    behind_commits: None,
                    main_dirty: None,
                    main_dirty_files_count: None,
                    target_worktree_dirty: None,
                    target_worktree_dirty_files_count: None,
                    has_origin_remote: None,
                    remote_provider: Some(pr.provider),
                    remote_repo: Some(pr.repo.clone()),
                    checks_summary: None,
                    review_summary: None,
                    commit_message: state
                        .delivery
                        .as_ref()
                        .and_then(|d| d.commit_message.clone())
                        .unwrap_or_else(|| pr.title.clone()),
                    commit_hash: None,
                    suggested_by_ai: None,
                    existing_pr: None,
                    natural_intent_hint: None,
                    escape_token: None,
                    submitting_title: None,
                    status_message: Some(msg),
                    can_push_after_merge: None,
                    can_sync_pr: Some(false),
                    conflict_detected: None,
                    main_dirty_detected: None,
                    pr_url: Some(pr.url.clone()),
                    open_url,
                }),
            ));
        }

        let diff = match prefetched_diff {
            Some(df) => df,
            None => {
                self.inner
                    .backend
                    .get_task_diff(&ws, &ref_item.task_id)
                    .await?
            }
        };
        let has_changes = diff.diff_stats.files_changed > 0
            || diff.diff_stats.additions > 0
            || diff.diff_stats.deletions > 0;
        let existing_pr = state
            .delivery
            .as_ref()
            .and_then(|d| d.pr.as_ref())
            .map(|pr| DeliverCardExistingPr {
                number: pr.number,
                url: pr.url.clone(),
                state: pr_state_str(pr.state).to_string(),
                title: Some(pr.title.clone()),
            });
        let has_active_worktree = state.worktree.enabled && diff.is_worktree;

        if !has_active_worktree || state.status == TaskStatus::Closed {
            if let Some(ex) = existing_pr {
                let pr_title = ex.title.as_deref().unwrap_or(&state.title);
                let msg = if ex.state == "open" {
                    format!(
                        "📌 PR #{} 正在评审中（本地 Worktree 已释放）：{pr_title}\n{}",
                        ex.number, ex.url
                    )
                } else {
                    format!(
                        "⚪ PR #{} 已关闭（本地 Worktree 已释放）：{pr_title}\n{}",
                        ex.number, ex.url
                    )
                };
                return Ok(ChannelOutboundMessage::with_card(
                    format!("{}\n{msg}", self.header(ref_item, Some(&state))),
                    ChannelCardPayload::Deliver(DeliverCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: ref_item.task_id.clone(),
                        title: state.title.clone(),
                        index: self.task_index_of(ref_item),
                        phase: DeliverCardPhase::Succeeded,
                        mode: DeliverCardMode::Pr,
                        branch_mode: None,
                        branch: state
                            .delivery
                            .as_ref()
                            .and_then(|d| d.pr.as_ref().map(|p| p.head_branch.clone()))
                            .or_else(|| state.worktree.branch.clone()),
                        base_branch: state
                            .delivery
                            .as_ref()
                            .and_then(|d| d.pr.as_ref().map(|p| p.base_branch.clone()))
                            .or_else(|| state.worktree.base_branch.clone()),
                        target_branch: None,
                        target_branch_checked_out_in: None,
                        files_changed: state
                            .delivery
                            .as_ref()
                            .and_then(|d| d.files_count)
                            .unwrap_or(diff.diff_stats.files_changed),
                        additions: diff.diff_stats.additions,
                        deletions: diff.diff_stats.deletions,
                        behind_commits: None,
                        main_dirty: None,
                        main_dirty_files_count: None,
                        target_worktree_dirty: None,
                        target_worktree_dirty_files_count: None,
                        has_origin_remote: None,
                        remote_provider: state
                            .delivery
                            .as_ref()
                            .and_then(|d| d.pr.as_ref().map(|p| p.provider))
                            .or(diff.remote_provider),
                        remote_repo: state
                            .delivery
                            .as_ref()
                            .and_then(|d| d.pr.as_ref().map(|p| p.repo.clone()))
                            .or(diff.remote_repo),
                        checks_summary: None,
                        review_summary: None,
                        commit_message: state
                            .delivery
                            .as_ref()
                            .and_then(|d| d.commit_message.clone())
                            .unwrap_or_else(|| pr_title.to_string()),
                        commit_hash: None,
                        suggested_by_ai: None,
                        existing_pr: None,
                        natural_intent_hint: None,
                        escape_token: None,
                        submitting_title: None,
                        status_message: Some(msg),
                        can_push_after_merge: None,
                        can_sync_pr: Some(ex.state == "open"),
                        conflict_detected: None,
                        main_dirty_detected: None,
                        pr_url: Some(ex.url),
                        open_url,
                    }),
                ));
            }
            if state.status == TaskStatus::Closed {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidTransition,
                    "该任务已关闭，无法执行交付操作",
                ));
            }
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "当前任务没有活跃的 Worktree 沙箱可交付",
            ));
        }

        let running_now = (normalize_task_ref_node_id(ws.node_id.as_deref()) == "local"
            && self
                .inner
                .backend
                .is_task_busy(&ref_item.root, &ref_item.task_id))
            || self
                .summary_of(ref_item)
                .await
                .is_some_and(|s| s.is_running);
        if running_now {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                "任务正在运行中，请等待当前轮完成后再交付",
            ));
        }

        if !has_changes && existing_pr.is_none() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "当前沙箱相对主干暂无代码改动可交付",
            ));
        }

        let fallback_subject = if !diff.suggested_commit_message.trim().is_empty() {
            diff.suggested_commit_message.as_str()
        } else {
            state.title.as_str()
        };
        let fallback = build_fallback_delivery_text(
            fallback_subject,
            &diff.observation.files,
            diff.diff_stats,
            None,
        );
        let commit_message = commit_message_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                if !fallback.subject.is_empty() {
                    fallback.subject
                } else {
                    state.title.clone()
                }
            });
        let branch_mode = diff
            .branch_mode
            .or(state.worktree.branch_mode)
            .unwrap_or(TaskBranchMode::Spawn);
        let is_attach = branch_mode == TaskBranchMode::Attach;
        let target_branch = diff
            .base_branch
            .clone()
            .or_else(|| state.worktree.base_branch.clone())
            .unwrap_or_else(|| "main".to_string());
        let target_worktree_dirty = if is_attach {
            false
        } else {
            diff.target_worktree_dirty
                .or(diff.main_dirty)
                .unwrap_or(false)
        };
        let target_worktree_dirty_files_count = if is_attach {
            0
        } else {
            diff.target_worktree_dirty_files_count
                .or(diff.main_dirty_files_count)
                .unwrap_or(0)
        };
        let (checks_summary, review_summary) = Self::format_deliver_signals(Some(&state), &diff);
        let has_origin_remote = resolve_has_origin_remote(Some(&diff));
        let can_guide_pr = diff.remote_provider.is_some() && has_origin_remote;
        let default_mode = if is_attach {
            if can_guide_pr && existing_pr.as_ref().is_some_and(|p| p.state == "open") {
                DeliverCardMode::Pr
            } else {
                DeliverCardMode::Commit
            }
        } else if can_guide_pr
            && (existing_pr.as_ref().is_some_and(|p| p.state == "open") || target_worktree_dirty)
        {
            DeliverCardMode::Pr
        } else {
            DeliverCardMode::Merge
        };
        let mode = match requested_mode {
            Some(DeliverCardMode::Pr) => DeliverCardMode::Pr,
            Some(DeliverCardMode::Commit) => DeliverCardMode::Commit,
            Some(DeliverCardMode::Merge) => {
                if is_attach {
                    DeliverCardMode::Commit
                } else {
                    DeliverCardMode::Merge
                }
            }
            None => default_mode,
        };
        let target_label_text = if target_branch == "main" || target_branch == "master" {
            "本地主干".to_string()
        } else {
            format!("分支 `{target_branch}`")
        };
        let dirty_where_text =
            if diff.target_branch_checked_out_in == Some(TargetBranchCheckedOutIn::OtherWorktree) {
                format!("分支 `{target_branch}` 所在工作区")
            } else {
                "主仓库工作区".to_string()
            };

        let mut text_lines = vec![
            self.header(ref_item, Some(&state)),
            natural_intent_hint
                .unwrap_or("确认交付当前任务：")
                .to_string(),
        ];
        if let Some(br) = diff.branch.as_deref() {
            if is_attach {
                text_lines.push(format!("附着分支：{br}"));
            } else {
                text_lines.push(format!("分支：{br} → {target_branch}"));
            }
        }
        text_lines.push(format!(
            "变更：{} 个文件 (+{} -{})",
            diff.diff_stats.files_changed, diff.diff_stats.additions, diff.diff_stats.deletions
        ));
        if let Some(cs) = checks_summary.as_deref() {
            text_lines.push(format!("检查：{cs}"));
        }
        if let Some(rs) = review_summary.as_deref() {
            text_lines.push(format!("审查：{rs}"));
        }
        if target_worktree_dirty {
            let count_str = if target_worktree_dirty_files_count > 0 {
                format!(" {target_worktree_dirty_files_count} 个")
            } else {
                String::new()
            };
            let suffix = if can_guide_pr {
                "，建议改为推送并创建 PR"
            } else {
                "，请先提交或暂存后再合入"
            };
            text_lines.push(format!(
                "提示：{dirty_where_text}存在{count_str}未提交改动，暂无法直接合入{target_label_text}{suffix}"
            ));
        }
        text_lines.push(format!("提交信息：{commit_message}"));

        Ok(ChannelOutboundMessage::with_card(
            text_lines.join("\n"),
            ChannelCardPayload::Deliver(DeliverCardPayload {
                project_id: ws.id.clone(),
                workspace_name: Self::workspace_label(&ws),
                task_id: ref_item.task_id.clone(),
                title: state.title.clone(),
                index: self.task_index_of(ref_item),
                phase: DeliverCardPhase::Confirm,
                mode,
                branch_mode: Some(branch_mode),
                branch: diff.branch,
                base_branch: diff.base_branch,
                target_branch: Some(target_branch),
                target_branch_checked_out_in: map_target_checked_out_in(
                    diff.target_branch_checked_out_in,
                ),
                files_changed: diff.diff_stats.files_changed,
                additions: diff.diff_stats.additions,
                deletions: diff.diff_stats.deletions,
                behind_commits: Some(diff.behind_commits.unwrap_or(0)),
                main_dirty: target_worktree_dirty.then_some(true),
                main_dirty_files_count: target_worktree_dirty
                    .then_some(target_worktree_dirty_files_count),
                target_worktree_dirty: target_worktree_dirty.then_some(true),
                target_worktree_dirty_files_count: target_worktree_dirty
                    .then_some(target_worktree_dirty_files_count),
                has_origin_remote: Some(has_origin_remote),
                remote_provider: diff.remote_provider,
                remote_repo: diff.remote_repo,
                checks_summary,
                review_summary,
                commit_message,
                commit_hash: None,
                suggested_by_ai: suggested_by_ai.then_some(true),
                existing_pr,
                natural_intent_hint: natural_intent_hint.map(ToString::to_string),
                escape_token: escape_token.map(ToString::to_string),
                submitting_title: None,
                status_message: None,
                can_push_after_merge: None,
                can_sync_pr: None,
                conflict_detected: None,
                main_dirty_detected: None,
                pr_url: None,
                open_url,
            }),
        ))
    }

    async fn build_promote_view(
        &self,
        ref_item: &TaskRef,
        close_source_opt: Option<bool>,
    ) -> MangosteenResult<ChannelOutboundMessage> {
        let ws = self.workspace_of_ref(ref_item).ok_or_else(|| {
            MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "仅支持将通用会话转入项目",
            )
        })?;
        if !self.is_general_workspace(Some(&ws)) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "仅支持将通用会话转入项目",
            ));
        }
        let state = self.read_task_strict(ref_item).await?.ok_or_else(|| {
            MangosteenError::new(MangosteenErrorCode::NotFound, "找不到该通用会话")
        })?;
        let plan_md = self
            .inner
            .backend
            .read_task_plan(&ws, &ref_item.task_id)
            .await
            .ok()
            .flatten();
        let has_plan = plan_md.as_deref().is_some_and(|p| !p.trim().is_empty());
        let has_discussion = !state.messages.is_empty()
            || state
                .compacted_summary
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
        let attachment_count = Self::count_unique_task_attachments(&state);

        let mut carry_summary = Vec::new();
        if has_plan {
            carry_summary.push("方案文档 plan.md".to_string());
        }
        if has_discussion {
            carry_summary.push("讨论交接摘要".to_string());
        }
        if attachment_count > 0 {
            carry_summary.push(format!("{attachment_count} 个附件"));
        }

        let mut source_close_note = None;
        let mut close_source = close_source_opt.unwrap_or(true);
        let is_running = self
            .inner
            .backend
            .is_task_busy(&ref_item.root, &ref_item.task_id)
            || self
                .summary_of(ref_item)
                .await
                .is_some_and(|s| s.is_running);
        if state.status == TaskStatus::Closed {
            source_close_note = Some("原通用会话已关闭，本次转入不会修改其状态。".to_string());
            close_source = false;
        } else if is_running {
            source_close_note = Some("原通用会话正在运行，转入后将保持打开。".to_string());
            close_source = false;
        } else if !state.queued_turns.is_empty() {
            source_close_note = Some("原通用会话有排队中的消息，转入后将保持打开。".to_string());
            close_source = false;
        }

        let projects: Vec<PromoteCardProjectItem> = (self.inner.projects)()
            .iter()
            .filter(|p| !self.is_general_workspace(Some(p)))
            .enumerate()
            .map(|(i, p)| PromoteCardProjectItem {
                index: i + 1,
                id: p.id.clone(),
                name: Self::workspace_label(p),
                online: p.online != Some(false),
            })
            .collect();
        let previous_promotions: Vec<PromoteCardPreviousItem> = state
            .promoted_to
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|item| PromoteCardPreviousItem {
                project_id: item.project_id.clone(),
                project_name: item.project_name.clone(),
                task_id: item.task_id.clone(),
                task_title: item.task_title.clone(),
            })
            .collect();
        let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);

        let project_lines = if projects.is_empty() {
            "当前没有可转入的项目，请先在 MGS 中添加项目。".to_string()
        } else {
            projects
                .iter()
                .map(|p| {
                    format!(
                        "- {}（{}）{}",
                        p.name,
                        p.id,
                        if p.online { "" } else { " [离线]" }
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        let mut text_lines = vec![format!(
            "{} · 转入项目",
            self.header(ref_item, Some(&state))
        )];
        if !carry_summary.is_empty() {
            text_lines.push(format!("将携带：{}", carry_summary.join(" · ")));
        }
        text_lines.push(project_lines);
        if !projects.is_empty() {
            text_lines.push("\n用法：/promote 项目名称 [首条指令]".to_string());
        }

        Ok(ChannelOutboundMessage::with_card(
            text_lines.join("\n"),
            ChannelCardPayload::Promote(PromoteCardPayload {
                source_project_id: ws.id.clone(),
                source_task_id: ref_item.task_id.clone(),
                workspace_name: Self::workspace_label(&ws),
                title: state.title.clone(),
                index: self.task_index_of(ref_item),
                phase: PromoteCardPhase::Select,
                close_source,
                source_close_note,
                carry_summary: (!carry_summary.is_empty()).then_some(carry_summary),
                previous_promotions: (!previous_promotions.is_empty())
                    .then_some(previous_promotions),
                projects,
                target_project_id: None,
                target_project_name: None,
                target_task_id: None,
                target_task_title: None,
                target_has_plan: None,
                status_message: None,
                open_url,
            }),
        ))
    }

    async fn run_promote_to_target(
        &self,
        source_ref: &TaskRef,
        source_ws: &ChannelWorkspace,
        source_state: &TaskState,
        target_ws: &ChannelWorkspace,
        close_source: bool,
        dispatched_prompt: bool,
    ) -> MangosteenResult<(TaskRef, ChannelOutboundMessage)> {
        let was_already_closed = source_state.status == TaskStatus::Closed;
        let res = self
            .inner
            .backend
            .promote_general_task(
                source_ws,
                &source_ref.task_id,
                target_ws,
                PromoteTaskBackendOptions {
                    title: None,
                    close_source: Some(close_source),
                },
            )
            .await?;
        let target_ref = Self::make_ref(target_ws, &res.task_id);
        self.focus(Some(&target_ref), Some(Some(&res.task_title)));
        if normalize_task_ref_node_id(source_ws.node_id.as_deref()) == "local" {
            (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                root: source_ref.root.clone(),
                id: source_ref.task_id.clone(),
                project_updated: false,
            });
        }
        if normalize_task_ref_node_id(target_ws.node_id.as_deref()) == "local" {
            (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                root: res.target_root.clone(),
                id: res.task_id.clone(),
                project_updated: true,
            });
        }

        let mut carry_parts = Vec::new();
        if res.copied_plan {
            carry_parts.push("方案文档 `plan.md`".to_string());
        }
        if res.has_summary {
            carry_parts.push("讨论交接摘要".to_string());
        }
        if res.copied_attachments_count > 0 {
            carry_parts.push(format!("{} 个附件", res.copied_attachments_count));
        }

        let source_line = if let Some(err) = res.source_update_error.as_deref() {
            format!("⚠️ 原通用会话未能自动更新/关闭（{err}），可稍后手动关闭。")
        } else {
            match res.source_close_skipped_reason {
                Some(mgs_core::engine::TaskPromotionCloseSkippedReason::Running) => {
                    "原通用会话仍在运行，已保持打开。".to_string()
                }
                Some(mgs_core::engine::TaskPromotionCloseSkippedReason::QueuedTurns) => {
                    "原通用会话存在排队中的消息，已保持打开。".to_string()
                }
                Some(mgs_core::engine::TaskPromotionCloseSkippedReason::StaleRevision) => {
                    "原通用会话在转入期间发生了新变更，已保持打开。".to_string()
                }
                Some(mgs_core::engine::TaskPromotionCloseSkippedReason::SizeLimit) => {
                    "原通用会话记录接近容量上限，已保留原样。".to_string()
                }
                None => {
                    if res.source_closed && !was_already_closed {
                        "原通用会话已自动归档关闭。".to_string()
                    } else if was_already_closed {
                        "原通用会话保持已关闭状态。".to_string()
                    } else {
                        "原通用会话已保持打开。".to_string()
                    }
                }
            }
        };
        let next_line = if dispatched_prompt {
            "已自动切换为当前任务，并开始执行你附带的指令。"
        } else {
            "已自动切换为当前任务，直接发送消息即可基于前序讨论开始工作。"
        };
        let mut status_lines = vec![format!(
            "✅ 已转入项目 **{}** 的新任务「{}」。",
            res.project_name, res.task_title
        )];
        if !carry_parts.is_empty() {
            status_lines.push(format!("**已携带内容**：{}", carry_parts.join(" · ")));
        }
        status_lines.push(format!("<font color='grey'>{source_line}</font>"));
        status_lines.push(format!("<font color='grey'>{next_line}</font>"));

        let open_url = self.task_open_url(Some(target_ws), &res.task_id);
        let plain_carry = if carry_parts.is_empty() {
            String::new()
        } else {
            format!("（{}）", carry_parts.join(" · ").replace('`', ""))
        };
        let plain_lines = [
            format!("[{}] {}", res.project_name, res.task_title),
            format!(
                "已从通用会话「{}」转入项目{plain_carry}。",
                source_state.title
            ),
            source_line,
            next_line.to_string(),
        ];

        Ok((
            target_ref,
            ChannelOutboundMessage::with_card(
                plain_lines.join("\n"),
                ChannelCardPayload::Promote(PromoteCardPayload {
                    source_project_id: source_ws.id.clone(),
                    source_task_id: source_ref.task_id.clone(),
                    workspace_name: Self::workspace_label(source_ws),
                    title: source_state.title.clone(),
                    index: self.task_index_of(source_ref),
                    phase: PromoteCardPhase::Succeeded,
                    close_source,
                    source_close_note: None,
                    carry_summary: None,
                    previous_promotions: None,
                    projects: Vec::new(),
                    target_project_id: Some(target_ws.id.clone()),
                    target_project_name: Some(res.project_name),
                    target_task_id: Some(res.task_id),
                    target_task_title: Some(res.task_title),
                    target_has_plan: Some(res.copied_plan),
                    status_message: Some(status_lines.join("\n")),
                    open_url,
                }),
            ),
        ))
    }
}

// ---------------------------------------------------------------------------
// Progress cards, dispatch, command routing, and event push
// ---------------------------------------------------------------------------

#[derive(Default)]
struct DispatchOptions {
    note: Option<String>,
    resources: Option<Vec<InboundResource>>,
    expected_focus_epoch: Option<u64>,
    skill_name: Option<String>,
    mode: Option<TaskInteractionMode>,
    slot: Option<ModelSlotScope>,
}

impl ChannelController {
    fn build_progress_message(
        &self,
        entry: &ActiveProgressCard,
        phase: ProgressCardPhase,
        stage_override: Option<&str>,
    ) -> ChannelOutboundMessage {
        let ws = self.workspace_of_ref(&entry.ref_item);
        let open_url = self.task_open_url(ws.as_ref(), &entry.ref_item.task_id);
        let elapsed_sec = ((now_millis() - entry.started_at) as f64 / 1000.0)
            .round()
            .max(1.0) as u64;
        let current_stage = stage_override.unwrap_or(&entry.stage_text);
        let header_str = task_header(
            &entry.workspace_name,
            &entry.title,
            self.task_index_of(&entry.ref_item),
        );
        let mut text_parts = vec![header_str];
        if let Some(note) = entry.note.as_deref() {
            text_parts.push(note.to_string());
        }
        text_parts.push(current_stage.to_string());

        ChannelOutboundMessage::with_card(
            text_parts.join("\n"),
            ChannelCardPayload::Progress(ProgressCardPayload {
                project_id: entry.project_id.clone(),
                workspace_name: entry.workspace_name.clone(),
                task_id: entry.ref_item.task_id.clone(),
                title: entry.title.clone(),
                index: self.task_index_of(&entry.ref_item),
                kind: Some(entry.kind),
                mode: entry.mode,
                phase,
                stage_text: current_stage.to_string(),
                note: entry.note.clone(),
                model_label: entry.model_label.clone(),
                tool_count: (entry.tool_count > 0).then_some(entry.tool_count),
                elapsed_sec: (phase != ProgressCardPhase::Running).then_some(elapsed_sec),
                open_url,
            }),
        )
    }

    fn flush_progress_patch(&self, is_checks: bool, key: String) {
        if !self.inner.transport.supports_update_message()
            || self.inner.stopped.load(Ordering::Acquire)
        {
            return;
        }
        let prepared = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            let map = if is_checks {
                &mut st.active_checks_progress
            } else {
                &mut st.active_progress
            };
            let Some(entry) = map.get_mut(&key) else {
                return;
            };
            if entry.patching || entry.finalized {
                return;
            }
            entry.dirty = false;
            entry.patching = true;
            entry.last_patched_at = now_millis();
            let barrier = AckBarrier::new();
            entry.patch_done = Some(barrier.clone());
            let msg = self.build_progress_message(entry, ProgressCardPhase::Running, None);
            (entry.message_id.clone(), msg, barrier)
        };

        let (message_id, msg, barrier) = prepared;
        let ctrl = self.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let ok = ctrl
                    .inner
                    .transport
                    .update_message(&message_id, msg)
                    .await
                    .unwrap_or(false);
                let should_reschedule = {
                    let mut st = ctrl
                        .inner
                        .state
                        .lock()
                        .expect("controller state mutex poisoned");
                    let map = if is_checks {
                        &mut st.active_checks_progress
                    } else {
                        &mut st.active_progress
                    };
                    if !ok {
                        if let Some(mut removed) = map.remove(&key)
                            && let Some(t) = removed.timer.take()
                        {
                            t.abort();
                        }
                        false
                    } else if let Some(entry) = map.get_mut(&key) {
                        entry.patching = false;
                        !entry.finalized
                            && entry.dirty
                            && !ctrl.inner.stopped.load(Ordering::Acquire)
                    } else {
                        false
                    }
                };
                barrier.release();
                if should_reschedule {
                    ctrl.schedule_progress_patch(is_checks, key);
                }
            });
        } else {
            barrier.release();
        }
    }

    fn schedule_progress_patch(&self, is_checks: bool, key: String) {
        if !self.inner.transport.supports_update_message()
            || self.inner.stopped.load(Ordering::Acquire)
        {
            return;
        }
        let wait_ms = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            let map = if is_checks {
                &mut st.active_checks_progress
            } else {
                &mut st.active_progress
            };
            let Some(entry) = map.get_mut(&key) else {
                return;
            };
            if entry.finalized {
                return;
            }
            entry.dirty = true;
            if entry.timer.is_some() || entry.patching {
                return;
            }
            let elapsed = (now_millis() - entry.last_patched_at).max(0) as u64;
            let wait = self.inner.progress_throttle_ms.saturating_sub(elapsed);
            if wait == 0 {
                None
            } else {
                let ctrl = self.clone();
                let key_clone = key.clone();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    let jh = handle.spawn(async move {
                        tokio::time::sleep(Duration::from_millis(wait)).await;
                        {
                            let mut st = ctrl
                                .inner
                                .state
                                .lock()
                                .expect("controller state mutex poisoned");
                            let map = if is_checks {
                                &mut st.active_checks_progress
                            } else {
                                &mut st.active_progress
                            };
                            if let Some(e) = map.get_mut(&key_clone) {
                                e.timer = None;
                            }
                        }
                        ctrl.flush_progress_patch(is_checks, key_clone);
                    });
                    entry.timer = Some(jh);
                }
                Some(wait)
            }
        };

        if wait_ms.is_none() {
            self.flush_progress_patch(is_checks, key);
        }
    }

    fn update_progress_stage(
        &self,
        ref_item: &TaskRef,
        stage_text: &str,
        increment_tool: bool,
        model_label: Option<&str>,
        silent: bool,
    ) {
        if self.inner.stopped.load(Ordering::Acquire) {
            return;
        }
        let key = task_key(ref_item);
        let should_schedule = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            if let Some(entry) = st.active_progress.get_mut(&key) {
                if entry.finalized {
                    return;
                }
                let mut changed = false;
                if increment_tool {
                    entry.tool_count += 1;
                    changed = true;
                }
                if let Some(ml) = model_label
                    && entry.model_label.as_deref() != Some(ml)
                {
                    entry.model_label = Some(ml.to_string());
                    changed = true;
                }
                if !stage_text.is_empty() && !silent && entry.stage_text != stage_text {
                    entry.stage_text = stage_text.to_string();
                    changed = true;
                }
                changed
            } else {
                if let Some(pre) = st.pre_ack_stages.get_mut(&key) {
                    if increment_tool {
                        pre.tool_count += 1;
                    }
                    if let Some(ml) = model_label {
                        pre.model_label = Some(ml.to_string());
                    }
                    if !stage_text.is_empty() && !silent {
                        pre.stage_text = Some(stage_text.to_string());
                    }
                }
                false
            }
        };
        if should_schedule {
            self.schedule_progress_patch(false, key);
        }
    }

    async fn finalize_progress_card(
        &self,
        is_checks: bool,
        ref_item: &TaskRef,
        status: ResultCardStatus,
        custom_stage: Option<&str>,
    ) {
        let key = task_key(ref_item);
        let removed = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            let map = if is_checks {
                &mut st.active_checks_progress
            } else {
                &mut st.active_progress
            };
            let Some(mut entry) = map.remove(&key) else {
                return;
            };
            entry.finalized = true;
            entry.dirty = false;
            if let Some(t) = entry.timer.take() {
                t.abort();
            }
            entry
        };

        if let Some(barrier) = removed.patch_done.as_ref() {
            barrier.wait().await;
        }
        if !self.inner.transport.supports_update_message()
            || self.inner.stopped.load(Ordering::Acquire)
        {
            return;
        }
        let phase = match status {
            ResultCardStatus::Succeeded => ProgressCardPhase::Succeeded,
            ResultCardStatus::Failed => ProgressCardPhase::Failed,
            ResultCardStatus::Cancelled => ProgressCardPhase::Cancelled,
        };
        let final_stage = custom_stage.unwrap_or(match status {
            ResultCardStatus::Succeeded => "已完成，结果已发送到下方",
            ResultCardStatus::Cancelled => "已停止运行",
            ResultCardStatus::Failed => "运行失败，详情见下方",
        });
        let msg = self.build_progress_message(&removed, phase, Some(final_stage));
        let _ = self
            .inner
            .transport
            .update_message(&removed.message_id, msg)
            .await;
    }

    async fn handle_pipeline_phase_event(
        &self,
        ref_item: &TaskRef,
        phase: Option<&str>,
        check_name: Option<&str>,
    ) {
        if self.inner.stopped.load(Ordering::Acquire) || !self.inner.store.is_tracked(ref_item) {
            return;
        }
        let Some(ws) = self.workspace_of_ref(ref_item) else {
            return;
        };
        let key = task_key(ref_item);

        if phase == Some("checks") {
            let stage_text = match check_name {
                Some(name) if !name.is_empty() => format!("正在自动检查：{name}…"),
                _ => "正在运行项目自动检查…".to_string(),
            };
            enum ChecksAction {
                Schedule,
                WaitBarrier(Arc<AckBarrier>),
                Create(Arc<AckBarrier>),
            }
            let action = {
                let mut st = self
                    .inner
                    .state
                    .lock()
                    .expect("controller state mutex poisoned");
                if let Some(existing) = st.active_checks_progress.get_mut(&key)
                    && !existing.finalized
                {
                    if existing.stage_text != stage_text {
                        existing.stage_text = stage_text.clone();
                        ChecksAction::Schedule
                    } else {
                        return;
                    }
                } else if let Some(barrier) = st.creating_checks_progress.get(&key) {
                    ChecksAction::WaitBarrier(barrier.clone())
                } else {
                    let barrier = AckBarrier::new();
                    st.creating_checks_progress
                        .insert(key.clone(), barrier.clone());
                    ChecksAction::Create(barrier)
                }
            };

            match action {
                ChecksAction::Schedule => {
                    self.schedule_progress_patch(true, key);
                }
                ChecksAction::WaitBarrier(barrier) => {
                    barrier.wait().await;
                    let changed = {
                        let mut st = self
                            .inner
                            .state
                            .lock()
                            .expect("controller state mutex poisoned");
                        if let Some(created) = st.active_checks_progress.get_mut(&key)
                            && !created.finalized
                            && created.stage_text != stage_text
                        {
                            created.stage_text = stage_text;
                            true
                        } else {
                            false
                        }
                    };
                    if changed {
                        self.schedule_progress_patch(true, key);
                    }
                }
                ChecksAction::Create(barrier) => {
                    let state = self.read_task(ref_item).await;
                    let title = state
                        .as_ref()
                        .map(|s| s.title.clone())
                        .unwrap_or_else(|| ref_item.task_id.clone());
                    let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                    let msg = ChannelOutboundMessage::with_card(
                        format!("{}\n{stage_text}", self.header(ref_item, state.as_ref())),
                        ChannelCardPayload::Progress(ProgressCardPayload {
                            project_id: ws.id.clone(),
                            workspace_name: Self::workspace_label(&ws),
                            task_id: ref_item.task_id.clone(),
                            title: title.clone(),
                            index: self.task_index_of(ref_item),
                            kind: Some(ProgressCardKind::Checks),
                            mode: None,
                            phase: ProgressCardPhase::Running,
                            stage_text: stage_text.clone(),
                            note: None,
                            model_label: None,
                            tool_count: None,
                            elapsed_sec: None,
                            open_url,
                        }),
                    );
                    let message_id = self
                        .send_message(
                            msg,
                            &format!("{}:checks:{}", ref_item.task_id, now_millis()),
                            Some(ref_item),
                            OutboundKind::Ack,
                            None,
                            None,
                        )
                        .await
                        .ok()
                        .flatten();
                    {
                        let mut st = self
                            .inner
                            .state
                            .lock()
                            .expect("controller state mutex poisoned");
                        if let Some(mid) = message_id
                            && self.inner.transport.supports_update_message()
                            && !self.inner.stopped.load(Ordering::Acquire)
                        {
                            let now = now_millis();
                            st.active_checks_progress.insert(
                                key.clone(),
                                ActiveProgressCard {
                                    message_id: mid,
                                    ref_item: ref_item.clone(),
                                    project_id: ws.id.clone(),
                                    workspace_name: Self::workspace_label(&ws),
                                    title,
                                    kind: ProgressCardKind::Checks,
                                    mode: None,
                                    code_root: None,
                                    note: None,
                                    model_label: None,
                                    started_at: now,
                                    stage_text,
                                    tool_count: 0,
                                    last_patched_at: now,
                                    dirty: false,
                                    timer: None,
                                    patching: false,
                                    patch_done: None,
                                    finalized: false,
                                },
                            );
                        }
                        st.creating_checks_progress.remove(&key);
                    }
                    barrier.release();
                }
            }
            return;
        }

        if phase.is_none() {
            let wait_barrier = {
                let st = self
                    .inner
                    .state
                    .lock()
                    .expect("controller state mutex poisoned");
                st.creating_checks_progress.get(&key).cloned()
            };
            if let Some(b) = wait_barrier {
                b.wait().await;
            }
            let has_active = {
                let st = self
                    .inner
                    .state
                    .lock()
                    .expect("controller state mutex poisoned");
                st.active_checks_progress.contains_key(&key)
            };
            if !has_active {
                return;
            }
            let state = self.read_task(ref_item).await;
            if let Some(snap) = state.as_ref().and_then(|s| s.latest_checks.as_ref()) {
                let lines: Vec<String> = snap
                    .results
                    .iter()
                    .map(|r| {
                        let icon = if r.skipped == Some(true) {
                            "⊘"
                        } else if r.passed {
                            "✓"
                        } else {
                            "✗"
                        };
                        let dur = if r.skipped == Some(true) {
                            "跳过".to_string()
                        } else {
                            format!("{:.1}s", r.duration_ms as f64 / 1000.0)
                        };
                        format!("{icon} {} ({dur})", r.name)
                    })
                    .collect();
                let stage = if !lines.is_empty() {
                    lines.join(" · ")
                } else if snap.all_passed {
                    "全部检查通过".to_string()
                } else {
                    "存在失败检查项".to_string()
                };
                self.finalize_progress_card(
                    true,
                    ref_item,
                    if snap.all_passed {
                        ResultCardStatus::Succeeded
                    } else {
                        ResultCardStatus::Failed
                    },
                    Some(&stage),
                )
                .await;
            } else {
                self.finalize_progress_card(
                    true,
                    ref_item,
                    ResultCardStatus::Succeeded,
                    Some("自动检查已结束"),
                )
                .await;
            }
        }
    }

    async fn download_inbound_resources(
        &self,
        message_id: &str,
        resources: &[InboundResource],
    ) -> MangosteenResult<Vec<StageUploadInput>> {
        if resources.is_empty() {
            return Ok(Vec::new());
        }
        if !self.inner.transport.supports_download_resource() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                "当前渠道未启用附件下载",
            ));
        }
        let mut files = Vec::with_capacity(resources.len());
        for (index, resource) in resources.iter().enumerate() {
            let bytes = self
                .inner
                .transport
                .download_resource(message_id, resource)
                .await?;
            let mut name = resource
                .name
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if resource.resource_type == InboundResourceType::Image {
                let detected = detect_raster_image_format(&bytes).ok_or_else(|| {
                    MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "无法识别图片格式，仅支持 PNG/JPEG/GIF/WebP",
                    )
                })?;
                let base = name.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(&name);
                let base = if base.is_empty() {
                    format!("feishu-image-{}", index + 1)
                } else {
                    base.to_string()
                };
                name = format!("{base}.{}", detected.ext);
            } else if name.is_empty() {
                name = format!("feishu-file-{}", index + 1);
            }
            files.push(StageUploadInput { name, bytes });
        }
        Ok(files)
    }

    async fn dispatch(
        &self,
        ref_item: &TaskRef,
        text: &str,
        source_id: &str,
        opts: DispatchOptions,
    ) {
        let Some(ws) = self.workspace_of_ref(ref_item) else {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain("找不到目标项目。"),
                    &format!("{source_id}:ack"),
                    Some(ref_item),
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return;
        };
        if ws.online == Some(false) {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain(format!(
                        "{}\n{}",
                        self.header(ref_item, None),
                        Self::offline_message(&ws)
                    )),
                    &format!("{source_id}:ack"),
                    Some(ref_item),
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return;
        }

        let current_epoch = self.inner.focus_epoch.load(Ordering::Acquire);
        if opts.expected_focus_epoch.is_none() || opts.expected_focus_epoch == Some(current_epoch) {
            self.focus(Some(ref_item), None);
        } else {
            self.inner.store.track(ref_item, None);
            self.inner.store.save();
        }

        let key = task_key(ref_item);
        let gate = AckBarrier::new();
        {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            st.pending_acks.insert(key.clone(), gate.clone());
            st.pre_ack_stages.insert(
                key.clone(),
                PreAckStage {
                    stage_text: None,
                    model_label: None,
                    tool_count: 0,
                },
            );
        }

        let mut dispatched_kind: Option<String> = None;
        let mut latest_state: Option<TaskState> = None;
        let mut chosen_model_label: Option<String> = None;
        let mut effective_mode = opts.mode;

        let dispatch_outcome: MangosteenResult<String> = async {
            let files = if let Some(res_list) = opts.resources.as_deref()
                && !res_list.is_empty()
            {
                Some(self.download_inbound_resources(source_id, res_list).await?)
            } else {
                None
            };
            let prompt = if !text.trim().is_empty() {
                text.trim().to_string()
            } else if opts.resources.as_deref().is_some_and(|r| {
                r.iter()
                    .all(|x| x.resource_type == InboundResourceType::Image)
            }) {
                "请查看图片附件并回复".to_string()
            } else {
                "请查看附件并回复".to_string()
            };
            let ws_node_id = normalize_task_ref_node_id(ws.node_id.as_deref());
            let pre_state = self.read_task(ref_item).await;
            effective_mode = opts.mode.or_else(|| pre_state.as_ref().map(|s| s.mode));
            let slot = opts.slot.unwrap_or_else(|| {
                if is_review_prefix(&prompt) {
                    ModelSlotScope::Review
                } else {
                    ModelSlotScope::Lead
                }
            });
            let runner_override = self.resolve_dispatch_model(ws_node_id, slot, pre_state.as_ref());
            if let Some(ref ov) = runner_override {
                chosen_model_label = Some(Self::format_model_target(Some(ov), slot));
            }
            let files_len = files.as_ref().map_or(0, Vec::len);
            let result = self
                .inner
                .backend
                .dispatch_task_turn(
                    &ws,
                    &ref_item.task_id,
                    DispatchTurnBackendInput {
                        text: prompt,
                        mode: opts.mode,
                        files,
                        runner_override,
                        skill_name: opts.skill_name.clone(),
                    },
                )
                .await?;
            dispatched_kind = Some(result.kind.clone());
            latest_state = self.read_task(ref_item).await;
            effective_mode = opts
                .mode
                .or_else(|| latest_state.as_ref().map(|s| s.mode))
                .or(effective_mode);
            let queued = latest_state.as_ref().map_or(0, |s| s.queued_turns.len());
            let att_count = result.attachment_count.unwrap_or(files_len);
            let att_note = if att_count > 0 {
                format!("（已附带 {att_count} 个附件）")
            } else {
                String::new()
            };
            let status = match result.kind.as_str() {
                "queued" => format!(
                    "已排队（第 {} 条）{att_note}，当前运行结束后处理",
                    queued.max(1)
                ),
                "steered" => format!("已插入当前运行{att_note}"),
                "checks" => {
                    if result.checks_all_passed == Some(true) {
                        "检查全部通过".to_string()
                    } else {
                        "检查未全部通过".to_string()
                    }
                }
                "compacted" => "上下文已压缩".to_string(),
                _ => format!("已发送{att_note}，正在处理…"),
            };
            Ok(status)
        }
        .await;

        let status = match dispatch_outcome {
            Ok(s) => s,
            Err(err) => format!("启动失败：{}", err.message),
        };

        let early = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            st.pre_ack_stages.remove(&key)
        };
        let initial_stage = early
            .as_ref()
            .and_then(|e| e.stage_text.clone())
            .unwrap_or(status);
        let initial_model = early
            .as_ref()
            .and_then(|e| e.model_label.clone())
            .or(chosen_model_label);
        let initial_tool_count = early.as_ref().map_or(0, |e| e.tool_count);

        let mut ack_lines = vec![self.header(ref_item, latest_state.as_ref())];
        if let Some(note) = opts.note.as_deref() {
            ack_lines.push(note.to_string());
        }
        ack_lines.push(initial_stage.clone());
        let ack_text = ack_lines.join("\n");
        let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);

        let ack_message = if dispatched_kind.as_deref() == Some("dispatched") {
            ChannelOutboundMessage::with_card(
                ack_text,
                ChannelCardPayload::Progress(ProgressCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: latest_state
                        .as_ref()
                        .map(|s| s.title.clone())
                        .unwrap_or_else(|| ref_item.task_id.clone()),
                    index: self.task_index_of(ref_item),
                    kind: Some(ProgressCardKind::Run),
                    mode: effective_mode,
                    phase: ProgressCardPhase::Running,
                    stage_text: initial_stage.clone(),
                    note: opts.note.clone(),
                    model_label: initial_model.clone(),
                    tool_count: (initial_tool_count > 0).then_some(initial_tool_count),
                    elapsed_sec: None,
                    open_url,
                }),
            )
        } else {
            ChannelOutboundMessage::plain(ack_text)
        };

        let message_id = self
            .send_message(
                ack_message,
                &format!("{source_id}:ack"),
                Some(ref_item),
                OutboundKind::Ack,
                None,
                None,
            )
            .await
            .unwrap_or_else(|_| {
                tracing::warn!("[mangosteen] 渠道确认消息发送失败");
                None
            });

        {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            if dispatched_kind.as_deref() == Some("dispatched")
                && let Some(mid) = message_id
                && self.inner.transport.supports_update_message()
            {
                if let Some(mut prev) = st.active_progress.remove(&key)
                    && let Some(t) = prev.timer.take()
                {
                    t.abort();
                }
                let now = now_millis();
                st.active_progress.insert(
                    key.clone(),
                    ActiveProgressCard {
                        message_id: mid,
                        ref_item: ref_item.clone(),
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        title: latest_state
                            .as_ref()
                            .map(|s| s.title.clone())
                            .unwrap_or_else(|| ref_item.task_id.clone()),
                        kind: ProgressCardKind::Run,
                        mode: effective_mode,
                        code_root: latest_state
                            .as_ref()
                            .and_then(|s| s.worktree.path.clone())
                            .or_else(|| Some(ws.root.clone())),
                        note: opts.note,
                        model_label: initial_model,
                        started_at: now,
                        stage_text: initial_stage,
                        tool_count: initial_tool_count,
                        last_patched_at: now,
                        dirty: false,
                        timer: None,
                        patching: false,
                        patch_done: None,
                        finalized: false,
                    },
                );
            }
            st.pre_ack_stages.remove(&key);
            if st
                .pending_acks
                .get(&key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &gate))
            {
                st.pending_acks.remove(&key);
            }
        }
        gate.release();
    }

    #[allow(clippy::too_many_arguments)]
    async fn create_and_dispatch(
        &self,
        ws: &ChannelWorkspace,
        text: &str,
        source_id: &str,
        note: Option<String>,
        resources: Option<Vec<InboundResource>>,
        skill_name: Option<String>,
        mode: Option<TaskInteractionMode>,
    ) -> MangosteenResult<()> {
        if ws.online == Some(false) {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain(Self::offline_message(ws)),
                    &format!("{source_id}:offline"),
                    None,
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return Ok(());
        }
        let expected_focus_epoch = self.inner.focus_epoch.load(Ordering::Acquire);
        let initial_prompt = if !text.trim().is_empty() {
            text.trim().to_string()
        } else if resources.as_deref().is_some_and(|r| {
            r.iter()
                .all(|x| x.resource_type == InboundResourceType::Image)
        }) {
            "图片附件".to_string()
        } else {
            "文件附件".to_string()
        };
        let is_general = self.is_general_workspace(Some(ws));
        let created_id = self
            .inner
            .backend
            .create_task(
                ws,
                CreateTaskBackendInput {
                    initial_prompt,
                    use_worktree: !is_general,
                    mode,
                },
            )
            .await?;
        let ref_item = Self::make_ref(ws, &created_id);
        if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
            (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                root: ws.root.clone(),
                id: created_id,
                project_updated: false,
            });
        }
        self.dispatch(
            &ref_item,
            text,
            source_id,
            DispatchOptions {
                note,
                resources,
                expected_focus_epoch: Some(expected_focus_epoch),
                skill_name,
                mode,
                slot: None,
            },
        )
        .await;
        Ok(())
    }

    async fn submit_elicitation_item(
        &self,
        ref_item: &TaskRef,
        item: &PendingElicitationItem,
        text: &str,
        source_id: &str,
        direct_reply: bool,
    ) -> MangosteenResult<()> {
        let Some(ws) = self.workspace_of_ref(ref_item) else {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain("找不到引用对应的项目。"),
                    &format!("{source_id}:answer"),
                    None,
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return Ok(());
        };
        if ws.online == Some(false) {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain(format!(
                        "{}\n{}",
                        self.header(ref_item, None),
                        Self::offline_message(&ws)
                    )),
                    &format!("{source_id}:answer"),
                    Some(ref_item),
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return Ok(());
        }
        let state = self.read_task(ref_item).await;
        let parsed = if item.mode == Some(mgs_protocol::ElicitationMode::Url) {
            let t = text.trim();
            let lower = t.to_lowercase();
            if matches!(lower.as_str(), "取消" | "/cancel" | "cancel" | "放弃") {
                Ok(ElicitationResponsePayload {
                    action: ElicitationAction::Cancel,
                    content: None,
                })
            } else if matches!(lower.as_str(), "拒绝" | "/decline" | "decline") {
                Ok(ElicitationResponsePayload {
                    action: ElicitationAction::Decline,
                    content: None,
                })
            } else if matches!(
                lower.as_str(),
                "确认" | "完成" | "已完成" | "继续" | "ok" | "yes" | "done"
            ) {
                Ok(ElicitationResponsePayload {
                    action: ElicitationAction::Accept,
                    content: None,
                })
            } else {
                Err("请先完成页面授权，再点击「已完成授权并继续」或回复「已完成」".to_string())
            }
        } else {
            parse_elicitation_answer(&item.fields, text)
        };

        let response = match parsed {
            Ok(resp) => resp,
            Err(err_msg) => {
                let body = if direct_reply {
                    format!(
                        "{}\n任务正在等待你回答问题：{err_msg}。请点击提问卡片按钮、直接回复有效答案，或「引用提问消息」回复，也可以发送 /stop 停止。",
                        self.header(ref_item, state.as_ref())
                    )
                } else {
                    format!(
                        "{}\n{err_msg}。请重新回复或「引用提问消息」回复。",
                        self.header(ref_item, state.as_ref())
                    )
                };
                let _ = self
                    .send_message(
                        ChannelOutboundMessage::plain(body),
                        &format!("{source_id}:answer"),
                        Some(ref_item),
                        OutboundKind::Info,
                        None,
                        None,
                    )
                    .await;
                return Ok(());
            }
        };

        let accepted = response.action == ElicitationAction::Accept;
        if let Err(err) = self
            .inner
            .backend
            .resolve_elicitation(&ws, &item.run_id, &item.elicitation_id, response)
            .await
        {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain(format!(
                        "{}\n{}",
                        self.header(ref_item, state.as_ref()),
                        err.message
                    )),
                    &format!("{source_id}:answer"),
                    Some(ref_item),
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return Ok(());
        }
        self.focus(Some(ref_item), None);
        let done = if accepted {
            "已提交回答，任务继续运行"
        } else {
            "已放弃回答"
        };
        let _ = self
            .send_message(
                ChannelOutboundMessage::plain(format!(
                    "{}\n{done}",
                    self.header(ref_item, state.as_ref())
                )),
                &format!("{source_id}:answer"),
                Some(ref_item),
                OutboundKind::Ack,
                None,
                None,
            )
            .await;
        Ok(())
    }

    async fn answer_quoted(
        &self,
        quoted: &MessageRef,
        text: &str,
        source_id: &str,
    ) -> MangosteenResult<()> {
        let ref_item = quoted.as_task_ref();
        let Some(ws) = self.workspace_of_ref(&ref_item) else {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain("找不到引用对应的项目。"),
                    &format!("{source_id}:answer"),
                    None,
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return Ok(());
        };
        if ws.online == Some(false) {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain(format!(
                        "{}\n{}",
                        self.header(&ref_item, None),
                        Self::offline_message(&ws)
                    )),
                    &format!("{source_id}:answer"),
                    Some(&ref_item),
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return Ok(());
        }
        let item = self
            .inner
            .backend
            .list_pending_elicitations(&ws)
            .await
            .unwrap_or_default()
            .into_iter()
            .find(|i| Some(i.elicitation_id.as_str()) == quoted.elicitation_id.as_deref());
        let state = self.read_task(&ref_item).await;
        let Some(item) = item else {
            let _ = self
                .send_message(
                    ChannelOutboundMessage::plain(format!(
                        "{}\n该提问已处理或已失效。",
                        self.header(&ref_item, state.as_ref())
                    )),
                    &format!("{source_id}:answer"),
                    Some(&ref_item),
                    OutboundKind::Info,
                    None,
                    None,
                )
                .await;
            return Ok(());
        };
        self.submit_elicitation_item(&ref_item, &item, text, source_id, false)
            .await
    }

    async fn set_mode_on_task(
        &self,
        ws: &ChannelWorkspace,
        ref_item: &TaskRef,
        mode: TaskInteractionMode,
    ) -> MangosteenResult<()> {
        self.inner
            .backend
            .set_task_mode(ws, &ref_item.task_id, mode)
            .await?;
        if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
            (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                root: ref_item.root.clone(),
                id: ref_item.task_id.clone(),
                project_updated: false,
            });
        }
        Ok(())
    }

    async fn maybe_intercept_natural_delivery(
        &self,
        ref_item: &TaskRef,
        ws: &ChannelWorkspace,
        state: &TaskState,
        text: &str,
        source_id: &str,
    ) -> bool {
        if self.is_general_workspace(Some(ws)) || state.mode == TaskInteractionMode::Plan {
            return false;
        }
        let Some(delivery_intent) = detect_natural_delivery_intent(text) else {
            return false;
        };
        let mode = match delivery_intent {
            DeliverIntentMode::Pr => DeliverCardMode::Pr,
            DeliverIntentMode::Merge => DeliverCardMode::Merge,
        };
        let escape_token = self.remember_escape_text(ref_item, text);
        let hint = "检测到你想交付当前任务，已为你打开交付确认卡片（不会静默执行合并或推送）；如需让 AI 修改代码，可点下方「仍作为对话发给 AI」。";
        match self
            .build_deliver_view(
                ref_item,
                Some(mode),
                None,
                false,
                Some(hint),
                Some(&escape_token),
            )
            .await
        {
            Ok(view) => {
                let _ = self
                    .send_message(
                        view,
                        &format!("{source_id}:deliver"),
                        Some(ref_item),
                        OutboundKind::Info,
                        None,
                        None,
                    )
                    .await;
                true
            }
            Err(_) => {
                let _ = self.take_escape_text(&escape_token);
                false
            }
        }
    }

    async fn reply_msg(
        &self,
        id: &str,
        message: ChannelOutboundMessage,
        ref_item: Option<&TaskRef>,
    ) -> MangosteenResult<()> {
        let _ = self
            .send_message(
                message,
                &format!("{id}:reply"),
                ref_item,
                OutboundKind::Info,
                None,
                None,
            )
            .await?;
        Ok(())
    }

    async fn reply_text(
        &self,
        id: &str,
        text: impl Into<String>,
        ref_item: Option<&TaskRef>,
    ) -> MangosteenResult<()> {
        self.reply_msg(id, ChannelOutboundMessage::plain(text), ref_item)
            .await
    }

    async fn handle_inbound(&self, msg: InboundMessage) -> MangosteenResult<()> {
        if !self.inner.store.mark_seen(&msg.message_id, None) {
            return Ok(());
        }
        self.inner.store.save();

        let quoted_id = msg.parent_id.as_deref().or(msg.root_id.as_deref());
        let quoted = msg
            .parent_id
            .as_deref()
            .and_then(|pid| self.inner.store.lookup_message(pid))
            .or_else(|| {
                msg.root_id
                    .as_deref()
                    .and_then(|rid| self.inner.store.lookup_message(rid))
            });
        let valid_quoted = quoted.filter(|q| self.workspace_of_ref(&q.as_task_ref()).is_some());
        let has_unresolved_quote = quoted_id.is_some() && valid_quoted.is_none();

        let intent = if !msg.text.is_empty() {
            parse_channel_text(&msg.text)
        } else {
            ChannelIntent::Text {
                text: String::new(),
            }
        };

        let text = match intent {
            ChannelIntent::Text { text } => text,
            other => {
                return self
                    .handle_command(other, msg, valid_quoted, has_unresolved_quote)
                    .await;
            }
        };

        let has_resources = msg.resources.as_ref().is_some_and(|r| !r.is_empty());

        if quoted_id.is_some() {
            let Some(vq) = valid_quoted else {
                return self
                    .reply_text(
                        &msg.message_id,
                        "找不到引用对应的任务。直接发消息会继续当前任务，或发送 /tasks 选择任务。",
                        None,
                    )
                    .await;
            };
            let quoted_ref = vq.as_task_ref();
            let quoted_ws = self.workspace_of_ref(&quoted_ref);
            if let Some(ws) = quoted_ws.as_ref()
                && ws.online == Some(false)
            {
                return self
                    .reply_text(
                        &msg.message_id,
                        format!(
                            "{}\n{}",
                            self.header(&quoted_ref, None),
                            Self::offline_message(ws)
                        ),
                        Some(&quoted_ref),
                    )
                    .await;
            }
            if vq.kind == OutboundKind::Elicitation {
                if text.is_empty() {
                    return self
                        .reply_text(
                            &msg.message_id,
                            format!(
                                "{}\n请使用文字或点击卡片按钮回答该问题。",
                                self.header(&quoted_ref, None)
                            ),
                            Some(&quoted_ref),
                        )
                        .await;
                }
                return self.answer_quoted(&vq, &text, &msg.message_id).await;
            }
            let state = match self.read_task_strict(&quoted_ref).await {
                Ok(s) => s,
                Err(err) => {
                    return self
                        .reply_text(
                            &msg.message_id,
                            format!("{}\n{}", self.header(&quoted_ref, None), err.message),
                            Some(&quoted_ref),
                        )
                        .await;
                }
            };
            let Some(state) = state.filter(|s| s.status != TaskStatus::Closed) else {
                return self
                    .reply_text(
                        &msg.message_id,
                        format!("{}\n该任务已关闭或不存在。", self.header(&quoted_ref, None)),
                        None,
                    )
                    .await;
            };
            if let Some(ws) = quoted_ws.as_ref()
                && !has_resources
                && self
                    .maybe_intercept_natural_delivery(
                        &quoted_ref,
                        ws,
                        &state,
                        &text,
                        &msg.message_id,
                    )
                    .await
            {
                return Ok(());
            }
            self.dispatch(
                &quoted_ref,
                &text,
                &msg.message_id,
                DispatchOptions {
                    resources: msg.resources,
                    ..Default::default()
                },
            )
            .await;
            return Ok(());
        }

        let current = self.inner.store.state_snapshot().focus;
        if let Some(cur) = current {
            let cur_ws = self.workspace_of_ref(&cur);
            if let Some(ws) = cur_ws.as_ref()
                && ws.online == Some(false)
            {
                return self
                    .reply_text(
                        &msg.message_id,
                        format!(
                            "{}\n{}可发送 /end 切换回其他在线项目。",
                            self.header(&cur, None),
                            Self::offline_message(ws)
                        ),
                        Some(&cur),
                    )
                    .await;
            }
            let state = match self.read_task_strict(&cur).await {
                Ok(s) => s,
                Err(err) => {
                    return self
                        .reply_text(
                            &msg.message_id,
                            format!(
                                "{}\n{}，已保留当前任务焦点，请稍后重试或发送 /end 切换。",
                                self.header(&cur, None),
                                err.message
                            ),
                            Some(&cur),
                        )
                        .await;
                }
            };
            if let Some(state) = state.filter(|s| s.status != TaskStatus::Closed) {
                let pending_items = self.pending_elicitations_for_task(&cur).await;
                if pending_items.len() == 1 && !text.is_empty() && !has_resources {
                    return self
                        .submit_elicitation_item(
                            &cur,
                            &pending_items[0],
                            &text,
                            &msg.message_id,
                            true,
                        )
                        .await;
                }
                if !pending_items.is_empty() {
                    return self
                        .reply_text(
                            &msg.message_id,
                            format!(
                                "{}\n任务正在等待你回答问题，请点击提问卡片按钮或「引用提问消息」回复，也可以发送 /stop 停止。",
                                self.header(&cur, Some(&state))
                            ),
                            Some(&cur),
                        )
                        .await;
                }
                if let Some(ws) = cur_ws.as_ref()
                    && !has_resources
                    && self
                        .maybe_intercept_natural_delivery(&cur, ws, &state, &text, &msg.message_id)
                        .await
                {
                    return Ok(());
                }
                self.dispatch(
                    &cur,
                    &text,
                    &msg.message_id,
                    DispatchOptions {
                        resources: msg.resources,
                        ..Default::default()
                    },
                )
                .await;
                return Ok(());
            }
            self.focus(None, None);
            let target_ws = self.resolve_new_target_workspace();
            return self
                .create_and_dispatch(
                    &target_ws,
                    &text,
                    &msg.message_id,
                    Some("原任务已关闭，已开启新对话".to_string()),
                    msg.resources,
                    None,
                    None,
                )
                .await;
        }

        let target_ws = self.resolve_new_target_workspace();
        self.create_and_dispatch(
            &target_ws,
            &text,
            &msg.message_id,
            None,
            msg.resources,
            None,
            None,
        )
        .await
    }

    async fn handle_command(
        &self,
        intent: ChannelIntent,
        msg: InboundMessage,
        quoted: Option<MessageRef>,
        has_unresolved_quote: bool,
    ) -> MangosteenResult<()> {
        let id = msg.message_id.clone();
        let unresolved_quote_msg =
            "找不到引用对应的任务，未执行操作。请取消引用直接发送，或附带任务编号。";
        let current = self.inner.store.state_snapshot().focus;
        let quoted_ref = quoted.as_ref().map(MessageRef::as_task_ref);
        let has_resources = msg.resources.as_ref().is_some_and(|r| !r.is_empty());

        match intent {
            ChannelIntent::Ping => self.reply_text(&id, "pong · MGS 已连接", None).await,
            ChannelIntent::Help => {
                let cur_state = match current.as_ref() {
                    Some(c) => self.read_task(c).await,
                    None => None,
                };
                let footer = match current.as_ref() {
                    Some(c) => format!("当前任务：{}", self.header(c, cur_state.as_ref())),
                    None => "当前没有任务".to_string(),
                };
                self.reply_text(&id, format!("{CHANNEL_HELP}\n\n{footer}"), None)
                    .await
            }
            ChannelIntent::UnknownCommand {
                command,
                args,
                raw_text: _,
            } => {
                if has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let target_ref = quoted_ref.clone().or_else(|| current.clone());
                let target_ws = if let Some(ref r) = target_ref {
                    self.workspace_of_ref(r)
                } else if let Some(pid) = self.inner.store.state_snapshot().pending_project_id {
                    self.workspace_by_id(&pid)
                        .or_else(|| Some(self.resolve_default_workspace()))
                } else {
                    Some(self.resolve_default_workspace())
                };

                if let Some(ws) = target_ws
                    && ws.online != Some(false)
                {
                    let skills = self
                        .inner
                        .backend
                        .list_skills(&ws)
                        .await
                        .unwrap_or_default();
                    if let Some(matched) = skills
                        .into_iter()
                        .find(|s| s.name.eq_ignore_ascii_case(&command))
                    {
                        let prompt_text = if !args.is_empty() {
                            args
                        } else {
                            format!("/{}", matched.name)
                        };
                        if let Some(ref r) = target_ref {
                            let state = match self.read_task_strict(r).await {
                                Ok(s) => s,
                                Err(err) => {
                                    return self
                                        .reply_text(
                                            &id,
                                            format!(
                                                "{}\n{}，已保留当前任务焦点，请稍后重试。",
                                                self.header(r, None),
                                                err.message
                                            ),
                                            Some(r),
                                        )
                                        .await;
                                }
                            };
                            if state
                                .as_ref()
                                .is_some_and(|s| s.status != TaskStatus::Closed)
                            {
                                self.dispatch(
                                    r,
                                    &prompt_text,
                                    &id,
                                    DispatchOptions {
                                        resources: msg.resources,
                                        skill_name: Some(matched.name),
                                        ..Default::default()
                                    },
                                )
                                .await;
                                return Ok(());
                            }
                            if quoted.is_some() {
                                return self
                                    .reply_text(
                                        &id,
                                        format!(
                                            "{}\n该任务已关闭或不存在。",
                                            self.header(r, state.as_ref())
                                        ),
                                        None,
                                    )
                                    .await;
                            }
                            self.focus(None, None);
                        }
                        let new_ws = self.resolve_new_target_workspace();
                        return self
                            .create_and_dispatch(
                                &new_ws,
                                &prompt_text,
                                &id,
                                None,
                                msg.resources,
                                Some(matched.name),
                                None,
                            )
                            .await;
                    }
                }
                self.reply_text(&id, format!("未知命令 /{command}\n\n{CHANNEL_HELP}"), None)
                    .await
            }
            ChannelIntent::Plan {
                subcommand,
                args,
                raw_text,
            } => {
                if has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let target_ref = quoted_ref.clone().or_else(|| current.clone());
                let Some(target_ref) = target_ref else {
                    if subcommand == PlanSubcommand::Show {
                        return self
                            .reply_text(
                                &id,
                                "当前没有任务，无法查看方案。发送 /plan 需求 可直接新建规划任务。",
                                None,
                            )
                            .await;
                    }
                    if args.is_empty() && !has_resources {
                        return self
                            .reply_text(
                                &id,
                                "当前没有任务。用法：/plan 你的需求（将以 Plan 只读模式开启新任务并生成 plan.md）。",
                                None,
                            )
                            .await;
                    }
                    let new_ws = self.resolve_new_target_workspace();
                    return self
                        .create_and_dispatch(
                            &new_ws,
                            &raw_text,
                            &id,
                            None,
                            msg.resources,
                            None,
                            Some(TaskInteractionMode::Plan),
                        )
                        .await;
                };
                let Some(ws) = self.workspace_of_ref(&target_ref) else {
                    return self.reply_text(&id, "找不到目标项目。", None).await;
                };
                if ws.online == Some(false) {
                    return self
                        .reply_text(&id, Self::offline_message(&ws), Some(&target_ref))
                        .await;
                }
                let state = match self.read_task_strict(&target_ref).await {
                    Ok(s) => s,
                    Err(err) => {
                        return self
                            .reply_text(
                                &id,
                                format!(
                                    "{}\n{}，已保留当前任务焦点，请稍后重试。",
                                    self.header(&target_ref, None),
                                    err.message
                                ),
                                Some(&target_ref),
                            )
                            .await;
                    }
                };
                let Some(state) = state.filter(|s| s.status != TaskStatus::Closed) else {
                    if quoted.is_none()
                        && subcommand == PlanSubcommand::Prompt
                        && (!args.is_empty() || has_resources)
                    {
                        self.focus(None, None);
                        let new_ws = self.resolve_new_target_workspace();
                        return self
                            .create_and_dispatch(
                                &new_ws,
                                &raw_text,
                                &id,
                                Some("原任务已关闭，已开启新规划任务".to_string()),
                                msg.resources,
                                None,
                                Some(TaskInteractionMode::Plan),
                            )
                            .await;
                    }
                    return self
                        .reply_text(
                            &id,
                            format!("{}\n该任务已关闭或不存在。", self.header(&target_ref, None)),
                            None,
                        )
                        .await;
                };

                let existing_plan = self
                    .inner
                    .backend
                    .read_task_plan(&ws, &target_ref.task_id)
                    .await
                    .ok()
                    .flatten();
                if subcommand == PlanSubcommand::Show
                    || (args.is_empty()
                        && !has_resources
                        && existing_plan
                            .as_deref()
                            .is_some_and(|p| !p.trim().is_empty()))
                {
                    let view = self
                        .build_plan_view(&target_ref, None, None, None, Some(existing_plan))
                        .await;
                    return self.reply_msg(&id, view, Some(&target_ref)).await;
                }
                if state.mode != TaskInteractionMode::Plan {
                    let _ = self
                        .set_mode_on_task(&ws, &target_ref, TaskInteractionMode::Plan)
                        .await;
                }
                self.dispatch(
                    &target_ref,
                    &raw_text,
                    &id,
                    DispatchOptions {
                        resources: msg.resources,
                        mode: Some(TaskInteractionMode::Plan),
                        slot: Some(ModelSlotScope::Lead),
                        ..Default::default()
                    },
                )
                .await;
                Ok(())
            }
            ChannelIntent::Go { text } => {
                if has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let Some(target_ref) = quoted_ref.or(current) else {
                    return self
                        .reply_text(&id, "当前没有任务。请先发送 /use 编号 选择任务。", None)
                        .await;
                };
                let Some(ws) = self.workspace_of_ref(&target_ref) else {
                    return self.reply_text(&id, "找不到目标项目。", None).await;
                };
                if ws.online == Some(false) {
                    return self
                        .reply_text(&id, Self::offline_message(&ws), Some(&target_ref))
                        .await;
                }
                let state = self.read_task(&target_ref).await;
                let Some(state) = state.filter(|s| s.status != TaskStatus::Closed) else {
                    return self
                        .reply_text(
                            &id,
                            format!("{}\n该任务已关闭或不存在。", self.header(&target_ref, None)),
                            None,
                        )
                        .await;
                };
                if state.mode != TaskInteractionMode::Auto {
                    let _ = self
                        .set_mode_on_task(&ws, &target_ref, TaskInteractionMode::Auto)
                        .await;
                }
                let prompt = if !text.is_empty() {
                    format!("方案已确认，请按照 plan.md 开始实施。补充要求：{text}")
                } else {
                    "方案已确认，请严格按照 plan.md 开始实施。".to_string()
                };
                self.dispatch(
                    &target_ref,
                    &prompt,
                    &id,
                    DispatchOptions {
                        mode: Some(TaskInteractionMode::Auto),
                        slot: Some(ModelSlotScope::Lead),
                        note: Some("已退出 Plan 只读模式，开始编码实施".to_string()),
                        ..Default::default()
                    },
                )
                .await;
                Ok(())
            }
            ChannelIntent::Auto => {
                if has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let Some(target_ref) = quoted_ref.or(current) else {
                    return self.reply_text(&id, "当前没有任务。", None).await;
                };
                let Some(ws) = self.workspace_of_ref(&target_ref) else {
                    return self.reply_text(&id, "找不到目标项目。", None).await;
                };
                if ws.online == Some(false) {
                    return self
                        .reply_text(&id, Self::offline_message(&ws), Some(&target_ref))
                        .await;
                }
                let state = self.read_task(&target_ref).await;
                let Some(state) = state.filter(|s| s.status != TaskStatus::Closed) else {
                    return self
                        .reply_text(
                            &id,
                            format!("{}\n该任务已关闭或不存在。", self.header(&target_ref, None)),
                            None,
                        )
                        .await;
                };
                self.set_mode_on_task(&ws, &target_ref, TaskInteractionMode::Auto)
                    .await?;
                self.reply_text(
                    &id,
                    format!(
                        "{}\n已切换回 Auto 编码模式，接下来直接发消息即可修改代码。",
                        self.header(&target_ref, Some(&state))
                    ),
                    Some(&target_ref),
                )
                .await
            }
            ChannelIntent::AgentSlash { command, text } => {
                if has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let Some(target_ref) = quoted_ref.or(current) else {
                    return self
                        .reply_text(
                            &id,
                            format!(
                                "当前没有任务，请先发送 /use 编号 选择任务后再使用 /{}。",
                                command.as_str()
                            ),
                            None,
                        )
                        .await;
                };
                let Some(ws) = self.workspace_of_ref(&target_ref) else {
                    return self.reply_text(&id, "找不到目标项目。", None).await;
                };
                if ws.online == Some(false) {
                    return self
                        .reply_text(&id, Self::offline_message(&ws), Some(&target_ref))
                        .await;
                }
                let state = match self.read_task_strict(&target_ref).await {
                    Ok(s) => s,
                    Err(err) => {
                        return self
                            .reply_text(
                                &id,
                                format!(
                                    "{}\n{}，已保留当前任务焦点，请稍后重试。",
                                    self.header(&target_ref, None),
                                    err.message
                                ),
                                Some(&target_ref),
                            )
                            .await;
                    }
                };
                if state.is_none()
                    || state
                        .as_ref()
                        .is_some_and(|s| s.status == TaskStatus::Closed)
                {
                    return self
                        .reply_text(
                            &id,
                            format!(
                                "{}\n该任务已关闭或不存在。",
                                self.header(&target_ref, state.as_ref())
                            ),
                            None,
                        )
                        .await;
                }
                self.dispatch(
                    &target_ref,
                    &text,
                    &id,
                    DispatchOptions {
                        resources: msg.resources,
                        slot: Some(if command == CoreAgentSlashCommand::Review {
                            ModelSlotScope::Review
                        } else {
                            ModelSlotScope::Lead
                        }),
                        ..Default::default()
                    },
                )
                .await;
                Ok(())
            }
            ChannelIntent::Diff { target } => {
                if target.is_none() && has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let ref_item = match target.as_deref() {
                    Some(t) => self.resolve_task(t, None).await,
                    None => quoted_ref.or(current),
                };
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                if let Some(w) = ws.as_ref()
                    && w.online == Some(false)
                {
                    return self
                        .reply_text(&id, Self::offline_message(w), ref_item.as_ref())
                        .await;
                }
                let Some(ref_item) = ref_item else {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                };
                if ws.is_none() || self.read_task(&ref_item).await.is_none() {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                }
                let view = self.build_diff_view(&ref_item).await?;
                self.reply_msg(&id, view, Some(&ref_item)).await
            }
            ChannelIntent::Deliver { target, mode } => {
                if target.is_none() && has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let ref_item = match target.as_deref() {
                    Some(t) => self.resolve_task(t, None).await,
                    None => quoted_ref.or(current),
                };
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                if let Some(w) = ws.as_ref()
                    && w.online == Some(false)
                {
                    return self
                        .reply_text(&id, Self::offline_message(w), ref_item.as_ref())
                        .await;
                }
                let Some(ref_item) = ref_item else {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                };
                if ws.is_none() || self.read_task(&ref_item).await.is_none() {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                }
                let card_mode = match mode {
                    DeliverIntentMode::Pr => DeliverCardMode::Pr,
                    DeliverIntentMode::Merge => DeliverCardMode::Merge,
                };
                let view = self
                    .build_deliver_view(&ref_item, Some(card_mode), None, false, None, None)
                    .await?;
                self.reply_msg(&id, view, Some(&ref_item)).await
            }
            ChannelIntent::Sync { target } => {
                if target.is_none() && has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let ref_item = match target.as_deref() {
                    Some(t) => self.resolve_task(t, None).await,
                    None => quoted_ref.or(current),
                };
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                if let Some(w) = ws.as_ref()
                    && w.online == Some(false)
                {
                    return self
                        .reply_text(&id, Self::offline_message(w), ref_item.as_ref())
                        .await;
                }
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                };
                if state.status == TaskStatus::Closed {
                    return self
                        .reply_text(
                            &id,
                            format!(
                                "{}\n该任务已关闭，无法同步主干。",
                                self.header(&ref_item, Some(&state))
                            ),
                            Some(&ref_item),
                        )
                        .await;
                }
                let running_sync = (normalize_task_ref_node_id(ws.node_id.as_deref()) == "local"
                    && self
                        .inner
                        .backend
                        .is_task_busy(&ref_item.root, &ref_item.task_id))
                    || self
                        .summary_of(&ref_item)
                        .await
                        .is_some_and(|s| s.is_running);
                if running_sync {
                    return self
                        .reply_text(
                            &id,
                            format!(
                                "{}\n任务正在运行中，请等待当前轮结束后再同步主干。",
                                self.header(&ref_item, Some(&state))
                            ),
                            Some(&ref_item),
                        )
                        .await;
                }
                let res = self
                    .inner
                    .backend
                    .sync_worktree_with_main(&ws, &ref_item.task_id)
                    .await?;
                if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                    (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                        root: ref_item.root.clone(),
                        id: ref_item.task_id.clone(),
                        project_updated: false,
                    });
                }
                self.reply_text(
                    &id,
                    format!(
                        "{}\n{}{}",
                        self.header(&ref_item, Some(&state)),
                        if res.conflict { "⚠️ " } else { "✅ " },
                        res.message
                    ),
                    Some(&ref_item),
                )
                .await
            }
            ChannelIntent::Push { target } => {
                if target.is_none() && has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let ref_item = match target.as_deref() {
                    Some(t) => self.resolve_task(t, None).await,
                    None => quoted_ref.or(current),
                };
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                if let Some(w) = ws.as_ref()
                    && w.online == Some(false)
                {
                    return self
                        .reply_text(&id, Self::offline_message(w), ref_item.as_ref())
                        .await;
                }
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                };
                let res = self
                    .inner
                    .backend
                    .push_task_delivery(
                        &ws,
                        &ref_item.task_id,
                        PushDeliveryBackendOptions::default(),
                    )
                    .await?;
                if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                    (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                        root: ref_item.root.clone(),
                        id: ref_item.task_id.clone(),
                        project_updated: true,
                    });
                }
                self.reply_text(
                    &id,
                    format!(
                        "{}\n✅ 已推送 `{}` 到 `{}`。",
                        self.header(&ref_item, Some(&state)),
                        res.delivery.target_branch.as_deref().unwrap_or("main"),
                        res.delivery.push_remote.as_deref().unwrap_or("origin"),
                    ),
                    Some(&ref_item),
                )
                .await
            }
            ChannelIntent::Close { target, force } => {
                if target.is_none() && has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let ref_item = match target.as_deref() {
                    Some(t) => self.resolve_task(t, None).await,
                    None => quoted_ref.or(current),
                };
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                if let Some(w) = ws.as_ref()
                    && w.online == Some(false)
                {
                    return self
                        .reply_text(&id, Self::offline_message(w), ref_item.as_ref())
                        .await;
                }
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                };
                if state.status == TaskStatus::Closed {
                    return self
                        .reply_text(
                            &id,
                            format!("{}\n该任务已经关闭。", self.header(&ref_item, Some(&state))),
                            Some(&ref_item),
                        )
                        .await;
                }
                let close_res = self
                    .inner
                    .backend
                    .close_task(
                        &ws,
                        &ref_item.task_id,
                        CloseTaskBackendOptions {
                            discard_worktree: force.then_some(true),
                        },
                    )
                    .await?;
                if close_res.needs_worktree_decision == Some(true) {
                    let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                    let msg_text = close_res.message.unwrap_or_else(|| {
                        "此任务沙箱中存在未合并代码改动，请确认关闭方式。".to_string()
                    });
                    let confirm_card = ChannelCardPayload::CloseConfirm(CloseConfirmCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: ref_item.task_id.clone(),
                        title: state.title.clone(),
                        index: self.task_index_of(&ref_item),
                        message: msg_text.clone(),
                        resolved_summary: None,
                        open_url,
                    });
                    return self
                        .reply_msg(
                            &id,
                            ChannelOutboundMessage::with_card(
                                format!("{}\n⚠️ {msg_text}", self.header(&ref_item, Some(&state))),
                                confirm_card,
                            ),
                            Some(&ref_item),
                        )
                        .await;
                }
                if same_task_ref(
                    self.inner.store.state_snapshot().focus.as_ref(),
                    Some(&ref_item),
                ) {
                    self.focus(None, None);
                }
                if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                    (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                        root: ref_item.root.clone(),
                        id: ref_item.task_id.clone(),
                        project_updated: false,
                    });
                }
                let clean_note = if close_res.worktree_cleaned == Some(true) {
                    "（已清理 Worktree）"
                } else {
                    ""
                };
                self.reply_text(
                    &id,
                    format!(
                        "{}\n已关闭任务{clean_note}。",
                        self.header(&ref_item, Some(&state))
                    ),
                    Some(&ref_item),
                )
                .await
            }
            ChannelIntent::Projects => {
                let view = self.build_projects_view();
                self.reply_msg(&id, view, None).await
            }
            ChannelIntent::Promote { target, prompt } => {
                if has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let Some(ref_item) = quoted_ref.or(current) else {
                    return self
                        .reply_text(
                            &id,
                            "当前没有进行中的任务。请先在通用会话中发消息，或引用某条通用会话消息再发送 /promote。",
                            None,
                        )
                        .await;
                };
                let ws = self.workspace_of_ref(&ref_item);
                if !self.is_general_workspace(ws.as_ref()) {
                    let label = ws
                        .as_ref()
                        .map(Self::workspace_label)
                        .unwrap_or_else(|| ref_item.root.clone());
                    return self
                        .reply_text(
                            &id,
                            format!("当前任务已属于项目「{label}」，无需转入。"),
                            Some(&ref_item),
                        )
                        .await;
                }
                let ws = ws.expect("general workspace exists");
                let Some(state) = self.read_task(&ref_item).await else {
                    return self.reply_text(&id, "找不到该通用会话。", None).await;
                };
                let Some(target_tok) = target else {
                    let view = self.build_promote_view(&ref_item, None).await?;
                    return self.reply_msg(&id, view, Some(&ref_item)).await;
                };
                let Some(target_ws) = self.resolve_target_project_for_promote(&target_tok) else {
                    return self
                        .reply_text(
                            &id,
                            format!("找不到项目「{target_tok}」。发送 /promote 打开项目选择卡片，或发送 /projects 查看项目列表。"),
                            Some(&ref_item),
                        )
                        .await;
                };
                if self.is_general_workspace(Some(&target_ws)) {
                    return self
                        .reply_text(
                            &id,
                            "不能转入通用会话，请选择具体的代码项目。",
                            Some(&ref_item),
                        )
                        .await;
                }
                if target_ws.online == Some(false) {
                    return self
                        .reply_text(&id, Self::offline_message(&target_ws), Some(&ref_item))
                        .await;
                }
                let inserted = {
                    let mut st = self
                        .inner
                        .state
                        .lock()
                        .expect("controller state mutex poisoned");
                    st.in_flight_promotes.insert(ref_item.task_id.clone())
                };
                if !inserted {
                    return self
                        .reply_text(&id, "该通用会话正在转入项目中，请稍候。", Some(&ref_item))
                        .await;
                }
                let has_initial_turn = !prompt.is_empty() || has_resources;
                let promote_res = self
                    .run_promote_to_target(
                        &ref_item,
                        &ws,
                        &state,
                        &target_ws,
                        true,
                        has_initial_turn,
                    )
                    .await;
                {
                    let mut st = self
                        .inner
                        .state
                        .lock()
                        .expect("controller state mutex poisoned");
                    st.in_flight_promotes.remove(&ref_item.task_id);
                }
                let (target_ref, message) = match promote_res {
                    Ok(v) => v,
                    Err(err) => {
                        return self
                            .reply_text(
                                &id,
                                format!(
                                    "{}\n❌ {}",
                                    self.header(&ref_item, Some(&state)),
                                    err.message
                                ),
                                Some(&ref_item),
                            )
                            .await;
                    }
                };
                let _ = self.reply_msg(&id, message, Some(&target_ref)).await;
                if has_initial_turn {
                    self.dispatch(
                        &target_ref,
                        &prompt,
                        &id,
                        DispatchOptions {
                            mode: Some(TaskInteractionMode::Auto),
                            slot: Some(ModelSlotScope::Lead),
                            resources: msg.resources,
                            ..Default::default()
                        },
                    )
                    .await;
                }
                Ok(())
            }
            ChannelIntent::Tasks => {
                let view = self.build_tasks_view().await;
                self.reply_msg(&id, view, None).await
            }
            ChannelIntent::Model { scope, target } => {
                let Some(t) = target else {
                    return self
                        .reply_msg(&id, self.build_models_view(None, scope), None)
                        .await;
                };
                if is_auto_model_keyword(&t) {
                    self.set_model(None, None, scope);
                    return self
                        .reply_msg(&id, self.build_models_view(None, scope), None)
                        .await;
                }
                let Some(matched) = self.resolve_model_query(&t, None) else {
                    return self
                        .reply_text(
                            &id,
                            format!("找不到匹配的可用模型「{t}」。发送 /model 查看可用列表。"),
                            None,
                        )
                        .await;
                };
                let target_model = ModelTarget {
                    harness: matched.harness,
                    model: matched.model,
                    reasoning_effort: if matched.effort_locked == Some(true) {
                        None
                    } else {
                        matched.default_effort
                    },
                };
                self.set_model(Some(&target_model), None, scope);
                self.reply_msg(&id, self.build_models_view(None, scope), None)
                    .await
            }
            ChannelIntent::Where => {
                if let Some(cur) = current
                    && self.read_task(&cur).await.is_some()
                {
                    let view = self.build_status_view(&cur, Some("当前任务"), false).await;
                    return self.reply_msg(&id, view, Some(&cur)).await;
                }
                self.reply_text(&id, "当前没有任务。直接发消息会新建对话。", None)
                    .await
            }
            ChannelIntent::End => {
                self.focus(None, None);
                self.reply_text(
                    &id,
                    "已结束当前任务（任务未关闭，可用 /tasks 找回）。下一条消息将开启新对话。",
                    None,
                )
                .await
            }
            ChannelIntent::Use { target } => {
                let ref_item = self.resolve_task(&target, None).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                if let Some(w) = ws.as_ref()
                    && w.online == Some(false)
                {
                    return self.reply_text(&id, Self::offline_message(w), None).await;
                }
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(state)) = (ref_item, state) else {
                    return self
                        .reply_text(&id, "找不到该任务。发送 /tasks 查看编号。", None)
                        .await;
                };
                if state.status == TaskStatus::Closed {
                    return self
                        .reply_text(
                            &id,
                            format!(
                                "{}\n该任务已关闭，无法继续。",
                                self.header(&ref_item, Some(&state))
                            ),
                            None,
                        )
                        .await;
                }
                self.focus(Some(&ref_item), None);
                let view = self
                    .build_status_view(&ref_item, Some("已切换当前任务"), true)
                    .await;
                self.reply_msg(&id, view, Some(&ref_item)).await
            }
            ChannelIntent::Status { target } => {
                if target.is_none() && has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let ref_item = match target.as_deref() {
                    Some(t) => self.resolve_task(t, None).await,
                    None => quoted_ref.or(current),
                };
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                if let Some(w) = ws.as_ref()
                    && w.online == Some(false)
                {
                    return self.reply_text(&id, Self::offline_message(w), None).await;
                }
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let Some(ref_item) = ref_item else {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                };
                if ws.is_none() || state.is_none() {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                }
                let view = self.build_status_view(&ref_item, None, false).await;
                self.reply_msg(&id, view, Some(&ref_item)).await
            }
            ChannelIntent::Stop { target } => {
                if target.is_none() && has_unresolved_quote {
                    return self.reply_text(&id, unresolved_quote_msg, None).await;
                }
                let ref_item = match target.as_deref() {
                    Some(t) => self.resolve_task(t, None).await,
                    None => quoted_ref.or(current),
                };
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                if let Some(w) = ws.as_ref()
                    && w.online == Some(false)
                {
                    return self.reply_text(&id, Self::offline_message(w), None).await;
                }
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return self
                        .reply_text(
                            &id,
                            if target.is_some() {
                                "找不到该任务。发送 /tasks 查看编号。"
                            } else {
                                "当前没有任务。"
                            },
                            None,
                        )
                        .await;
                };
                let cancelled = self
                    .inner
                    .backend
                    .cancel_task_run(&ws, &ref_item.task_id)
                    .await?;
                if cancelled && normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                    (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                        root: ref_item.root.clone(),
                        id: ref_item.task_id.clone(),
                        project_updated: false,
                    });
                }
                self.reply_text(
                    &id,
                    format!(
                        "{}\n{}",
                        self.header(&ref_item, Some(&state)),
                        if cancelled {
                            "已请求停止"
                        } else {
                            "没有正在运行的任务"
                        }
                    ),
                    Some(&ref_item),
                )
                .await
            }
            ChannelIntent::New { target, text } => {
                let Some(target_tok) = target else {
                    if has_resources {
                        let def = self.resolve_default_workspace();
                        return self
                            .create_and_dispatch(&def, "", &id, None, msg.resources, None, None)
                            .await;
                    }
                    self.focus(None, None);
                    let def = self.resolve_default_workspace();
                    return self
                        .reply_text(
                            &id,
                            format!(
                                "好的，下一条消息将在「{}」开启新对话。",
                                Self::workspace_label(&def)
                            ),
                            None,
                        )
                        .await;
                };
                let project = self.resolve_project(&target_tok);
                if let Some(p) = project.as_ref()
                    && p.online == Some(false)
                {
                    return self.reply_text(&id, Self::offline_message(p), None).await;
                }
                let prompt = if project.is_some() {
                    drop_first_token(&text)
                } else {
                    text
                };
                if let Some(p) = project.as_ref()
                    && prompt.is_empty()
                {
                    if has_resources {
                        return self
                            .create_and_dispatch(p, "", &id, None, msg.resources, None, None)
                            .await;
                    }
                    self.pick_pending_project(Some(&p.id));
                    return self
                        .reply_text(
                            &id,
                            format!(
                                "已选定「{}」，直接发送下一条消息即可在此新建任务。",
                                Self::workspace_label(p)
                            ),
                            None,
                        )
                        .await;
                }
                if prompt.is_empty() && !has_resources {
                    return self
                        .reply_text(
                            &id,
                            "用法：/new [项目] 需求。发送 /projects 查看项目编号。",
                            None,
                        )
                        .await;
                }
                let target_ws = project.unwrap_or_else(|| self.resolve_default_workspace());
                let starts_with_plan = is_plan_prefix(&prompt);
                self.create_and_dispatch(
                    &target_ws,
                    &prompt,
                    &id,
                    None,
                    msg.resources,
                    None,
                    starts_with_plan.then_some(TaskInteractionMode::Plan),
                )
                .await
            }
            ChannelIntent::Text { .. } => Ok(()),
        }
    }

    // -----------------------------------------------------------------------
    // Event subscription & push handlers
    // -----------------------------------------------------------------------

    async fn upload_result_images(
        &self,
        ws: Option<&ChannelWorkspace>,
        task_id: &str,
        message: Option<&TaskMessage>,
    ) -> Vec<ResultCardImage> {
        let (Some(ws), Some(msg)) = (ws, message) else {
            return Vec::new();
        };
        if !self.inner.transport.supports_upload_image() {
            return Vec::new();
        }
        let Some(attachments) = msg.attachments.as_deref() else {
            return Vec::new();
        };
        let mut uploaded = Vec::new();
        for att in attachments
            .iter()
            .filter(|a| {
                a.mime_type.starts_with("image/")
                    && a.size > 0
                    && (a.size as usize) <= MAX_UPLOAD_IMAGE_BYTES
            })
            .take(RESULT_IMAGES_LIMIT)
        {
            if let Ok(Some(bytes)) = self.inner.backend.read_attachment(ws, task_id, att).await
                && !bytes.is_empty()
            {
                let name = if att.name.is_empty() {
                    format!("{}.png", att.id)
                } else {
                    att.name.clone()
                };
                if let Ok(Some(image_key)) = self.inner.transport.upload_image(bytes, &name).await {
                    let caption = att
                        .caption
                        .clone()
                        .filter(|c| !c.is_empty())
                        .or_else(|| (!att.name.is_empty()).then(|| att.name.clone()));
                    uploaded.push(ResultCardImage { image_key, caption });
                }
            }
        }
        uploaded
    }

    async fn wait_pending_ack(&self, ref_item: &TaskRef) {
        let key = task_key(ref_item);
        let barrier = {
            let st = self
                .inner
                .state
                .lock()
                .expect("controller state mutex poisoned");
            st.pending_acks.get(&key).cloned()
        };
        if let Some(b) = barrier {
            b.wait().await;
        }
    }

    async fn push_result(
        &self,
        root: &str,
        task_id: &str,
        run: AgentRunRecord,
        node_id: Option<&str>,
    ) {
        let norm_node = normalize_task_ref_node_id(node_id);
        let ref_item = TaskRef {
            root: root.to_string(),
            task_id: task_id.to_string(),
            node_id: (norm_node != "local").then(|| norm_node.to_string()),
        };
        self.wait_pending_ack(&ref_item).await;
        let status = match run.status {
            RunStatus::Cancelled => ResultCardStatus::Cancelled,
            RunStatus::Failed => ResultCardStatus::Failed,
            _ => ResultCardStatus::Succeeded,
        };
        self.finalize_progress_card(false, &ref_item, status, None)
            .await;
        let Some(state) = self.read_task(&ref_item).await else {
            return;
        };
        let ws = self.workspace_of_ref(&ref_item);
        let code_root = state
            .worktree
            .path
            .as_deref()
            .or_else(|| ws.as_ref().map(|w| w.root.as_str()))
            .unwrap_or(root);
        let is_review = run.action == AgentAction::Review;
        let is_plan = run.action == AgentAction::Plan;
        let message = if is_review {
            last_message(Some(&state), |m| {
                m.run_id.as_deref() == Some(run.id.as_str())
                    && matches!(
                        m.role,
                        TaskMessageRole::Reviewer | TaskMessageRole::Assistant
                    )
            })
        } else {
            last_message(Some(&state), |m| {
                m.run_id.as_deref() == Some(run.id.as_str()) && m.role == TaskMessageRole::Assistant
            })
        };
        let model_label = if !run.model.is_empty() {
            Some(if !run.harness.is_empty() {
                format!("{} / {}", run.harness, run.model)
            } else {
                run.model.clone()
            })
        } else {
            None
        };
        let open_url = self.task_open_url(ws.as_ref(), task_id);

        if is_plan
            && status == ResultCardStatus::Succeeded
            && let Some(w) = ws.as_ref()
            && let Ok(Some(plan_md)) = self.inner.backend.read_task_plan(w, task_id).await
            && !plan_md.trim().is_empty()
        {
            let raw_note = message.map(|m| m.text.trim()).unwrap_or("");
            let clean_note = (!raw_note.is_empty()
                && raw_note != "已完成本轮处理。"
                && raw_note.chars().count() < 360)
                .then(|| sanitize_markdown_for_feishu(raw_note, Some(code_root)));
            let heading = if state.mode == TaskInteractionMode::Plan {
                "方案已更新 · Plan 只读模式"
            } else {
                "技术方案已生成"
            };
            let plan_view = self
                .build_plan_view(
                    &ref_item,
                    Some(heading),
                    clean_note.as_deref(),
                    model_label.as_deref(),
                    Some(Some(plan_md)),
                )
                .await;
            let _ = self
                .send_message(
                    plan_view,
                    &format!("{}:result", run.id),
                    Some(&ref_item),
                    OutboundKind::Result,
                    Some(run.id),
                    None,
                )
                .await;
            return;
        }

        let review_report = if is_review {
            message
                .and_then(|m| m.review_report.as_ref())
                .or(state.latest_review.as_ref())
        } else {
            None
        };
        let raw_body = match status {
            ResultCardStatus::Cancelled => "⏹ 运行已停止".to_string(),
            ResultCardStatus::Failed => {
                let detail = run
                    .error_summary
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(|s| {
                        let clipped: String = s.chars().take(300).collect();
                        format!("：{clipped}")
                    })
                    .unwrap_or_default();
                format!("❌ 运行失败{detail}\n请在 MGS 查看详情")
            }
            ResultCardStatus::Succeeded => {
                let msg_text = message.map(|m| m.text.trim()).unwrap_or("");
                if !msg_text.is_empty() {
                    msg_text.to_string()
                } else if let Some(rr) = review_report {
                    format_review_report_markdown(rr)
                } else {
                    "本轮运行已完成".to_string()
                }
            }
        };
        let body = if status == ResultCardStatus::Succeeded {
            sanitize_markdown_for_feishu(&raw_body, Some(code_root))
        } else {
            raw_body
        };
        let images = if status == ResultCardStatus::Succeeded {
            self.upload_result_images(ws.as_ref(), task_id, message)
                .await
        } else {
            Vec::new()
        };
        let is_general = self.is_general_workspace(ws.as_ref());
        let has_changes = !is_general
            && (run.code_changed == Some(true)
                || (state.worktree.enabled && state.latest_checks.is_some()));

        let card = ChannelCardPayload::Result(ResultCardPayload {
            project_id: ws
                .as_ref()
                .map(|w| w.id.clone())
                .unwrap_or_else(|| self.inner.general.id.clone()),
            workspace_name: ws
                .as_ref()
                .map(Self::workspace_label)
                .unwrap_or_else(|| "?".to_string()),
            task_id: task_id.to_string(),
            title: state.title.clone(),
            index: self.task_index_of(&ref_item),
            status,
            action: Some(if is_review {
                ResultCardAction::Review
            } else if is_plan {
                ResultCardAction::Plan
            } else {
                ResultCardAction::Turn
            }),
            mode: Some(state.mode),
            is_general: Some(is_general),
            has_changes: Some(has_changes),
            review_verdict: review_report.map(|r| r.verdict),
            review_findings_count: review_report
                .map(|r| r.findings.as_deref().map_or(0, |f| f.len())),
            model_label,
            body: body.clone(),
            images: (!images.is_empty()).then_some(images),
            open_url,
        });
        let _ = self
            .send_message(
                ChannelOutboundMessage::with_card(
                    format!(
                        "{}\n{}",
                        self.header(&ref_item, Some(&state)),
                        truncate_body(&body, MAX_REPLY_CHARS)
                    ),
                    card,
                ),
                &format!("{}:result", run.id),
                Some(&ref_item),
                OutboundKind::Result,
                Some(run.id),
                None,
            )
            .await;
    }

    async fn push_elicitation(&self, item: PendingElicitationItem, node_id: Option<&str>) {
        let norm_node = normalize_task_ref_node_id(node_id);
        let ref_item = TaskRef {
            root: item.root.clone(),
            task_id: item.task_id.clone(),
            node_id: (norm_node != "local").then(|| norm_node.to_string()),
        };
        self.wait_pending_ack(&ref_item).await;
        let state = self.read_task(&ref_item).await;
        let ws = self.workspace_of_ref(&ref_item);
        let open_url = self.task_open_url(ws.as_ref(), &item.task_id);
        let text = format!(
            "{}\n{}",
            self.header(&ref_item, state.as_ref()),
            format_elicitation(&item)
        );
        let elicitation_id = item.elicitation_id.clone();
        let run_id = item.run_id.clone();
        let card = ChannelCardPayload::Elicitation(ElicitationCardPayload {
            project_id: ws
                .as_ref()
                .map(|w| w.id.clone())
                .unwrap_or_else(|| self.inner.general.id.clone()),
            workspace_name: ws
                .as_ref()
                .map(Self::workspace_label)
                .unwrap_or_else(|| "?".to_string()),
            task_id: item.task_id.clone(),
            title: state
                .as_ref()
                .map(|s| s.title.clone())
                .unwrap_or_else(|| item.task_id.clone()),
            index: self.task_index_of(&ref_item),
            item,
            resolved_status: None,
            resolved_summary: None,
            open_url,
        });
        let _ = self
            .send_message(
                ChannelOutboundMessage::with_card(text, card),
                &format!("{elicitation_id}:ask"),
                Some(&ref_item),
                OutboundKind::Elicitation,
                Some(run_id),
                Some(elicitation_id),
            )
            .await;
    }

    async fn push_attention(&self, event: ChannelAttentionEvent) -> MangosteenResult<()> {
        let norm_node = normalize_task_ref_node_id(event.node_id.as_deref());
        let ref_item = TaskRef {
            root: event.root.clone(),
            task_id: event.task_id.clone(),
            node_id: (norm_node != "local").then(|| norm_node.to_string()),
        };
        let Some(ws) = self.workspace_of_ref(&ref_item) else {
            return Ok(());
        };
        if self.inner.store.is_tracked(&ref_item)
            && (event.kind == "review_block"
                || (event.kind == "attention" && event.title.contains("任务运行失败")))
        {
            return Ok(());
        }
        let state = self.read_task(&ref_item).await;
        static PREFIX_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
        let prefix_re = PREFIX_RE.get_or_init(|| Regex::new(r"^Mangosteen\s*·\s*").unwrap());
        let raw_title = if event.title.is_empty() {
            "需要你处理"
        } else {
            event.title.as_str()
        };
        let title = prefix_re.replace(raw_title, "").to_string();
        let trimmed_body = event
            .body
            .as_deref()
            .map(str::trim)
            .filter(|b| !b.is_empty())
            .map(ToString::to_string);
        let body_text = trimmed_body
            .as_deref()
            .map(|b| format!("\n{}", truncate_body(b, 1800)))
            .unwrap_or_default();
        let is_focus = same_task_ref(
            self.inner.store.state_snapshot().focus.as_ref(),
            Some(&ref_item),
        );
        let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
        let card = ChannelCardPayload::Attention(AttentionCardPayload {
            project_id: ws.id.clone(),
            workspace_name: Self::workspace_label(&ws),
            task_id: ref_item.task_id.clone(),
            title: state
                .as_ref()
                .map(|s| s.title.clone())
                .unwrap_or_else(|| ref_item.task_id.clone()),
            index: self.task_index_of(&ref_item),
            kind: event.kind.clone(),
            alert_title: title.clone(),
            body: trimmed_body,
            is_focus,
            is_general: Some(self.is_general_workspace(Some(&ws))),
            open_url,
        });
        let at_str = event.at.map(|v| v.to_string()).unwrap_or_default();
        let _ = self
            .send_message(
                ChannelOutboundMessage::with_card(
                    format!(
                        "{}\n🔔 {title}{body_text}\n\n引用本消息回复可继续该任务。",
                        self.header(&ref_item, state.as_ref())
                    ),
                    card,
                ),
                &format!("{}:{}:{at_str}", ref_item.task_id, event.kind),
                Some(&ref_item),
                OutboundKind::Attention,
                None,
                None,
            )
            .await?;
        Ok(())
    }

    fn on_backend_event(&self, event: Value) {
        if self.inner.stopped.load(Ordering::Acquire) {
            return;
        }
        let Some(obj) = event.as_object() else {
            return;
        };
        let ev_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let event_node_id = obj
            .get("nodeId")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        if ev_type == "elicitation.pending" {
            if let Some(raw_item) = obj.get("item")
                && let Ok(item) = serde_json::from_value::<PendingElicitationItem>(raw_item.clone())
                && self
                    .workspace_of(&item.root, event_node_id.as_deref())
                    .is_some()
            {
                let ctrl = self.clone();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        ctrl.push_elicitation(item, event_node_id.as_deref()).await;
                    });
                }
            }
            return;
        }

        let Some(root) = obj.get("root").and_then(Value::as_str) else {
            return;
        };
        let Some(task_id) = obj.get("taskId").and_then(Value::as_str) else {
            return;
        };
        let norm_node = normalize_task_ref_node_id(event_node_id.as_deref());
        let ref_item = TaskRef {
            root: root.to_string(),
            task_id: task_id.to_string(),
            node_id: (norm_node != "local").then(|| norm_node.to_string()),
        };

        match ev_type {
            "run.started" => {
                let run_obj = obj.get("run").and_then(Value::as_object);
                let model_label = run_obj
                    .and_then(|r| r.get("model").and_then(Value::as_str))
                    .filter(|m| !m.is_empty())
                    .map(|model| {
                        let harness = run_obj
                            .and_then(|r| r.get("harness").and_then(Value::as_str))
                            .unwrap_or("");
                        if !harness.is_empty() {
                            format!("{harness} / {model}")
                        } else {
                            model.to_string()
                        }
                    });
                let action = run_obj
                    .and_then(|r| r.get("action").and_then(Value::as_str))
                    .unwrap_or("");
                let stage = match action {
                    "review" => "正在独立审查代码改动…",
                    "plan" => "正在分析需求并规划方案…",
                    _ => "正在分析上下文与思考…",
                };
                self.update_progress_stage(&ref_item, stage, false, model_label.as_deref(), false);
            }
            "run.trace" => {
                if let Some(raw_trace) = obj.get("event")
                    && let Ok(trace) = serde_json::from_value::<RunTraceEvent>(raw_trace.clone())
                {
                    match trace.payload {
                        RunTraceEventPayload::ToolStart {
                            tool_name,
                            category,
                            summary,
                            files_touched,
                            ..
                        } => {
                            let key = task_key(&ref_item);
                            let code_root = {
                                let st = self
                                    .inner
                                    .state
                                    .lock()
                                    .expect("controller state mutex poisoned");
                                st.active_progress
                                    .get(&key)
                                    .and_then(|e| e.code_root.clone())
                                    .unwrap_or_else(|| root.to_string())
                            };
                            let formatted = format_tool_progress_label(
                                ToolProgressInput {
                                    tool_name: Some(&tool_name),
                                    category: Some(tool_category_str(category)),
                                    summary: Some(&summary),
                                    files_touched: files_touched.as_deref(),
                                },
                                Some(&code_root),
                            );
                            self.update_progress_stage(
                                &ref_item,
                                &formatted.label,
                                !formatted.silent,
                                None,
                                formatted.silent,
                            );
                        }
                        RunTraceEventPayload::Thinking { .. } => {
                            self.update_progress_stage(
                                &ref_item,
                                "正在思考中…",
                                false,
                                None,
                                false,
                            );
                        }
                        _ => {}
                    }
                }
            }
            "run.delta" => {
                let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
                if kind == "thinking" {
                    self.update_progress_stage(&ref_item, "正在深度思考…", false, None, false);
                } else if obj
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|t| !t.trim().is_empty())
                {
                    self.update_progress_stage(&ref_item, "正在生成回复…", false, None, false);
                }
            }
            "pipeline.phase" => {
                let phase = obj
                    .get("phase")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let check_name = obj
                    .get("checkName")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let ctrl = self.clone();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        ctrl.handle_pipeline_phase_event(
                            &ref_item,
                            phase.as_deref(),
                            check_name.as_deref(),
                        )
                        .await;
                    });
                }
            }
            "run.ended" => {
                if obj.get("ephemeral").and_then(Value::as_bool) == Some(true) {
                    return;
                }
                if let Some(raw_run) = obj.get("run")
                    && let Ok(run) = serde_json::from_value::<AgentRunRecord>(raw_run.clone())
                {
                    if run.id.is_empty()
                        || !matches!(
                            run.action,
                            AgentAction::Turn | AgentAction::Plan | AgentAction::Review
                        )
                    {
                        return;
                    }
                    if !self.inner.store.is_tracked(&ref_item) {
                        return;
                    }
                    let ctrl = self.clone();
                    let root_owned = root.to_string();
                    let task_id_owned = task_id.to_string();
                    if let Ok(handle) = tokio::runtime::Handle::try_current() {
                        handle.spawn(async move {
                            ctrl.push_result(
                                &root_owned,
                                &task_id_owned,
                                run,
                                event_node_id.as_deref(),
                            )
                            .await;
                        });
                    }
                }
            }
            "task.attention" => {
                let kind = obj
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("attention");
                if kind == "elicitation" {
                    return;
                }
                let att_event = ChannelAttentionEvent {
                    root: root.to_string(),
                    task_id: task_id.to_string(),
                    node_id: event_node_id,
                    kind: kind.to_string(),
                    title: obj
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    body: obj
                        .get("body")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    at: obj.get("at").and_then(Value::as_i64),
                };
                self.notify_attention(att_event);
            }
            _ => {}
        }
    }
}

impl ChannelController {
    /// Handles an interactive card callback action (`card.action.trigger`).
    ///
    /// Mirrors `handleCardAction` in `src/hub/channels/controller.ts`.
    pub async fn handle_card_action(
        &self,
        value: &Map<String, Value>,
        ctx: ChannelCardActionContext,
    ) -> ChannelCardActionResult {
        if self.inner.stopped.load(Ordering::Acquire) {
            return ChannelCardActionResult::toast(CardToastType::Warning, "机器人已停止");
        }
        let action = value.get("action").and_then(Value::as_str).unwrap_or("");
        let str_val = |key: &str| -> String {
            value
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        let form_str = |key: &str| -> String {
            ctx.form_value
                .as_ref()
                .and_then(|fv| fv.get(key))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string()
        };
        let resolve_scope = || -> ModelSlotScope {
            if str_val("scope") == "review" {
                ModelSlotScope::Review
            } else {
                ModelSlotScope::Lead
            }
        };
        let resolve_node_for_card = || -> String {
            let explicit_node = str_val("nodeId");
            if !explicit_node.is_empty() {
                return explicit_node;
            }
            let project_id = str_val("projectId");
            if !project_id.is_empty()
                && let Some(ws) = self.workspace_by_id(&project_id)
            {
                return normalize_task_ref_node_id(ws.node_id.as_deref()).to_string();
            }
            self.active_model_node_id()
        };
        let optional_project_id = || -> Option<String> {
            let pid = str_val("projectId");
            (!pid.is_empty()).then_some(pid)
        };

        match action {
            "noop" => ChannelCardActionResult::toast(CardToastType::Info, "已是当前任务"),
            "new_chat" => {
                self.focus(None, None);
                let def = self.resolve_default_workspace();
                ChannelCardActionResult::toast(
                    CardToastType::Success,
                    format!("已解除当前任务，下一条消息将在「{}」开新对话", def.name),
                )
            }
            "refresh_tasks" => {
                let view = self.build_tasks_view().await;
                if let Some(card) = view.card {
                    ChannelCardActionResult::with_card(CardToastType::Info, "任务列表已刷新", card)
                } else {
                    ChannelCardActionResult::toast(CardToastType::Info, "任务列表已刷新")
                }
            }
            "open_models" => {
                let target_node = resolve_node_for_card();
                let scope = resolve_scope();
                if str_val("spawn") == "1" {
                    let ctrl = self.clone();
                    let view = self.build_models_view(Some(&target_node), scope);
                    let scope_tag = if scope == ModelSlotScope::Review {
                        "review"
                    } else {
                        "lead"
                    };
                    let key = format!("models:{target_node}:{scope_tag}:{}", now_millis());
                    tokio::spawn(async move {
                        let _ = ctrl
                            .send_message(view, &key, None, OutboundKind::Info, None, None)
                            .await;
                    });
                    return ChannelCardActionResult::toast(
                        CardToastType::Info,
                        "已发送模型切换卡片",
                    );
                }
                let view = self.build_models_view(Some(&target_node), scope);
                if let Some(card) = view.card {
                    ChannelCardActionResult::with_card(
                        CardToastType::Info,
                        "请选择要使用的模型",
                        card,
                    )
                } else {
                    ChannelCardActionResult::toast(CardToastType::Info, "请选择要使用的模型")
                }
            }
            "switch_model_scope" => {
                let target_node = resolve_node_for_card();
                let scope = resolve_scope();
                let msg = if scope == ModelSlotScope::Review {
                    "已切换至审查模型设置"
                } else {
                    "已切换至主程模型设置"
                };
                let view = self.build_models_view(Some(&target_node), scope);
                if let Some(card) = view.card {
                    ChannelCardActionResult::with_card(CardToastType::Info, msg, card)
                } else {
                    ChannelCardActionResult::toast(CardToastType::Info, msg)
                }
            }
            "reset_model" => {
                let target_node = resolve_node_for_card();
                let scope = resolve_scope();
                self.set_model(None, Some(&target_node), scope);
                let msg = if scope == ModelSlotScope::Review {
                    "审查模型已恢复自动异构"
                } else {
                    "已恢复自动路由"
                };
                let view = self.build_models_view(Some(&target_node), scope);
                if let Some(card) = view.card {
                    ChannelCardActionResult::with_card(CardToastType::Success, msg, card)
                } else {
                    ChannelCardActionResult::toast(CardToastType::Success, msg)
                }
            }
            "select_model" => {
                let target_node = resolve_node_for_card();
                let scope = resolve_scope();
                let harness = str_val("harness");
                let model = str_val("model");
                let matched = self
                    .available_models(Some(&target_node))
                    .into_iter()
                    .find(|m| {
                        serde_json::to_value(m.harness)
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_string))
                            .as_deref()
                            == Some(harness.as_str())
                            && m.model == model
                    });
                let Some(matched) = matched else {
                    let view = self.build_models_view(Some(&target_node), scope);
                    return match view.card {
                        Some(card) => ChannelCardActionResult::with_card(
                            CardToastType::Error,
                            "该模型当前不可用，请刷新列表",
                            card,
                        ),
                        None => ChannelCardActionResult::toast(
                            CardToastType::Error,
                            "该模型当前不可用，请刷新列表",
                        ),
                    };
                };
                let next_target = ModelTarget {
                    harness: matched.harness,
                    model: matched.model.clone(),
                    reasoning_effort: if matched.effort_locked == Some(true) {
                        None
                    } else {
                        matched.default_effort
                    },
                };
                self.set_model(Some(&next_target), Some(&target_node), scope);
                let slot_label = if scope == ModelSlotScope::Review {
                    "审查模型"
                } else {
                    "主程模型"
                };
                let msg = format!("已切换{slot_label}：{}", matched.model);
                let view = self.build_models_view(Some(&target_node), scope);
                match view.card {
                    Some(card) => {
                        ChannelCardActionResult::with_card(CardToastType::Success, msg, card)
                    }
                    None => ChannelCardActionResult::toast(CardToastType::Success, msg),
                }
            }
            "select_effort" => {
                let target_node = resolve_node_for_card();
                let scope = resolve_scope();
                let effort_str = str_val("effort");
                let effort =
                    serde_json::from_value::<ReasoningEffort>(Value::String(effort_str.clone()))
                        .ok();
                let Some(current) = self.get_model(Some(&target_node), scope) else {
                    let view = self.build_models_view(Some(&target_node), scope);
                    return match view.card {
                        Some(card) => ChannelCardActionResult::with_card(
                            CardToastType::Warning,
                            "请先选择一个模型",
                            card,
                        ),
                        None => ChannelCardActionResult::toast(
                            CardToastType::Warning,
                            "请先选择一个模型",
                        ),
                    };
                };
                let matched = self
                    .available_models(Some(&target_node))
                    .into_iter()
                    .find(|m| m.harness == current.harness && m.model == current.model);
                let supported = effort.is_some_and(|e| {
                    matched.as_ref().is_some_and(|m| {
                        m.effort_locked != Some(true)
                            && m.supported_efforts
                                .as_deref()
                                .is_some_and(|list| list.contains(&e))
                    })
                });
                if !supported {
                    let view = self.build_models_view(Some(&target_node), scope);
                    return match view.card {
                        Some(card) => ChannelCardActionResult::with_card(
                            CardToastType::Warning,
                            "当前模型不支持该思考深度",
                            card,
                        ),
                        None => ChannelCardActionResult::toast(
                            CardToastType::Warning,
                            "当前模型不支持该思考深度",
                        ),
                    };
                }
                let updated = ModelTarget {
                    harness: current.harness,
                    model: current.model,
                    reasoning_effort: effort,
                };
                self.set_model(Some(&updated), Some(&target_node), scope);
                let view = self.build_models_view(Some(&target_node), scope);
                let msg = format!("思考深度已设为：{effort_str}");
                match view.card {
                    Some(card) => {
                        ChannelCardActionResult::with_card(CardToastType::Success, msg, card)
                    }
                    None => ChannelCardActionResult::toast(CardToastType::Success, msg),
                }
            }
            "pick_project" => {
                let project_id = str_val("projectId");
                let Some(ws) = self.workspace_by_id(&project_id) else {
                    let view = self.build_projects_view();
                    return match view.card {
                        Some(card) => ChannelCardActionResult::with_card(
                            CardToastType::Error,
                            "项目不存在或已移除",
                            card,
                        ),
                        None => ChannelCardActionResult::toast(
                            CardToastType::Error,
                            "项目不存在或已移除",
                        ),
                    };
                };
                if ws.online == Some(false) {
                    let view = self.build_projects_view();
                    let msg = Self::offline_message(&ws);
                    return match view.card {
                        Some(card) => {
                            ChannelCardActionResult::with_card(CardToastType::Warning, msg, card)
                        }
                        None => ChannelCardActionResult::toast(CardToastType::Warning, msg),
                    };
                }
                self.pick_pending_project(Some(&ws.id));
                let view = self.build_projects_view();
                let msg = format!(
                    "已选定「{}」，直接发下一条消息即可新建任务",
                    Self::workspace_label(&ws)
                );
                match view.card {
                    Some(card) => {
                        ChannelCardActionResult::with_card(CardToastType::Success, msg, card)
                    }
                    None => ChannelCardActionResult::toast(CardToastType::Success, msg),
                }
            }
            "use_task" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(state)) = (ref_item, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "该任务已关闭，无法继续",
                    );
                }
                self.focus(Some(&ref_item), Some(Some(&state.title)));
                let origin = str_val("origin");
                if origin == "attention" {
                    let ctrl = self.clone();
                    let ref_owned = ref_item.clone();
                    tokio::spawn(async move {
                        let view = ctrl
                            .build_status_view(&ref_owned, Some("已切换当前任务"), true)
                            .await;
                        let key = format!("use:{}:{}", ref_owned.task_id, now_millis());
                        let _ = ctrl
                            .send_message(
                                view,
                                &key,
                                Some(&ref_owned),
                                OutboundKind::Info,
                                None,
                                None,
                            )
                            .await;
                    });
                    return ChannelCardActionResult::toast(
                        CardToastType::Success,
                        format!("已切换到：{}", state.title),
                    );
                }
                let card = if origin == "tasks" {
                    self.build_tasks_view().await.card
                } else {
                    self.build_status_view(&ref_item, Some("已切换当前任务"), true)
                        .await
                        .card
                };
                let msg = format!("已切换到：{}", state.title);
                match card {
                    Some(c) => ChannelCardActionResult::with_card(CardToastType::Success, msg, c),
                    None => ChannelCardActionResult::toast(CardToastType::Success, msg),
                }
            }
            "end_focus" => {
                let task_id = str_val("taskId");
                let current = self.inner.store.state_snapshot().focus;
                let ref_item = if !task_id.is_empty() {
                    self.resolve_task(&task_id, None).await
                } else {
                    current.clone()
                };
                if !task_id.is_empty()
                    && current.as_ref().map(|f| f.task_id.as_str()) != Some(task_id.as_str())
                {
                    let card = match ref_item.as_ref() {
                        Some(r) if self.read_task(r).await.is_some() => {
                            self.build_status_view(r, Some("任务状态"), false)
                                .await
                                .card
                        }
                        _ => None,
                    };
                    return match card {
                        Some(c) => ChannelCardActionResult::with_card(
                            CardToastType::Info,
                            "当前任务已切换，无需解除",
                            c,
                        ),
                        None => ChannelCardActionResult::toast(
                            CardToastType::Info,
                            "当前任务已切换，无需解除",
                        ),
                    };
                }
                self.focus(None, None);
                let card = match ref_item.as_ref() {
                    Some(r) if self.read_task(r).await.is_some() => {
                        self.build_status_view(r, Some("任务状态"), false)
                            .await
                            .card
                    }
                    _ => None,
                };
                match card {
                    Some(c) => {
                        ChannelCardActionResult::with_card(CardToastType::Info, "已解除当前任务", c)
                    }
                    None => ChannelCardActionResult::toast(CardToastType::Info, "已解除当前任务"),
                }
            }
            "open_status" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let Some(ref_item) = self.resolve_task(&task_id, pid.as_deref()).await else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                let ctrl = self.clone();
                tokio::spawn(async move {
                    let view = ctrl.build_status_view(&ref_item, None, false).await;
                    let key = format!("status:{}:{}", ref_item.task_id, now_millis());
                    let _ = ctrl
                        .send_message(view, &key, Some(&ref_item), OutboundKind::Info, None, None)
                        .await;
                });
                ChannelCardActionResult::toast(CardToastType::Info, "已发送任务状态卡片")
            }
            "refresh_status" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let Some(ref_item) = self.resolve_task(&task_id, pid.as_deref()).await else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                let view = self.build_status_view(&ref_item, None, false).await;
                match view.card {
                    Some(c) => {
                        ChannelCardActionResult::with_card(CardToastType::Info, "状态已刷新", c)
                    }
                    None => ChannelCardActionResult::toast(CardToastType::Info, "状态已刷新"),
                }
            }
            "open_diff" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let Some(ref_item) = self.resolve_task(&task_id, pid.as_deref()).await else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                let ctrl = self.clone();
                tokio::spawn(async move {
                    match ctrl.build_diff_view(&ref_item).await {
                        Ok(view) => {
                            let key = format!("diff:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .send_message(
                                    view,
                                    &key,
                                    Some(&ref_item),
                                    OutboundKind::Info,
                                    None,
                                    None,
                                )
                                .await;
                        }
                        Err(err) => {
                            let key = format!("diff-err:{}:{}", ref_item.task_id, now_millis());
                            let text = format!("{}\n{}", ctrl.header(&ref_item, None), err.message);
                            let _ = ctrl
                                .send_message(
                                    ChannelOutboundMessage::plain(text),
                                    &key,
                                    Some(&ref_item),
                                    OutboundKind::Info,
                                    None,
                                    None,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::toast(CardToastType::Info, "已发送代码变更摘要")
            }
            "refresh_diff" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let Some(ref_item) = self.resolve_task(&task_id, pid.as_deref()).await else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                match self.build_diff_view(&ref_item).await {
                    Ok(view) => match view.card {
                        Some(c) => ChannelCardActionResult::with_card(
                            CardToastType::Info,
                            "Diff 已刷新",
                            c,
                        ),
                        None => ChannelCardActionResult::toast(CardToastType::Info, "Diff 已刷新"),
                    },
                    Err(err) => ChannelCardActionResult::toast(CardToastType::Error, err.message),
                }
            }
            "open_plan" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let Some(ref_item) = self.resolve_task(&task_id, pid.as_deref()).await else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                let ctrl = self.clone();
                tokio::spawn(async move {
                    let view = ctrl
                        .build_plan_view(&ref_item, None, None, None, None)
                        .await;
                    let key = format!("plan:{}:{}", ref_item.task_id, now_millis());
                    let _ = ctrl
                        .send_message(view, &key, Some(&ref_item), OutboundKind::Info, None, None)
                        .await;
                });
                ChannelCardActionResult::toast(CardToastType::Info, "已发送技术方案卡片")
            }
            "read_full_plan" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                let ctrl = self.clone();
                tokio::spawn(async move {
                    let raw_plan = ctrl
                        .inner
                        .backend
                        .read_task_plan(&ws, &ref_item.task_id)
                        .await
                        .ok()
                        .flatten();
                    let Some(raw_plan) = raw_plan.filter(|p| !p.trim().is_empty()) else {
                        let key = format!("plan-full:{}:{}", ref_item.task_id, now_millis());
                        let text = format!(
                            "{}\n当前暂无 plan.md 方案内容。",
                            ctrl.header(&ref_item, Some(&state))
                        );
                        let _ = ctrl
                            .send_message(
                                ChannelOutboundMessage::plain(text),
                                &key,
                                Some(&ref_item),
                                OutboundKind::Info,
                                None,
                                None,
                            )
                            .await;
                        return;
                    };
                    let sanitized =
                        sanitize_markdown_for_feishu(&raw_plan, state.worktree.path.as_deref());
                    let chunks = split_markdown_chunks(&sanitized, 4_800);
                    let ts = now_millis();
                    let total = chunks.len();
                    for (i, chunk) in chunks.into_iter().enumerate() {
                        let part_tag = if total > 1 {
                            format!("（第 {}/{total} 段）", i + 1)
                        } else {
                            String::new()
                        };
                        let text = format!(
                            "{}\n📄 完整技术方案{part_tag}\n\n{chunk}",
                            ctrl.header(&ref_item, Some(&state))
                        );
                        let key = format!("plan-full:{}:{ts}:{i}", ref_item.task_id);
                        let _ = ctrl
                            .send_message(
                                ChannelOutboundMessage::plain(text),
                                &key,
                                Some(&ref_item),
                                OutboundKind::Info,
                                None,
                                None,
                            )
                            .await;
                    }
                });
                ChannelCardActionResult::toast(CardToastType::Info, "正在分段发送完整方案…")
            }
            "enter_plan_mode" | "exit_plan_mode" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(CardToastType::Warning, "该任务已关闭");
                }
                let next_mode = if action == "enter_plan_mode" {
                    TaskInteractionMode::Plan
                } else {
                    TaskInteractionMode::Auto
                };
                if let Err(err) = self.set_mode_on_task(&ws, &ref_item, next_mode).await {
                    return ChannelCardActionResult::toast(CardToastType::Error, err.message);
                }
                let card = if str_val("origin") == "plan" {
                    self.build_plan_view(&ref_item, None, None, None, None)
                        .await
                        .card
                } else {
                    None
                };
                let msg = if next_mode == TaskInteractionMode::Plan {
                    "已进入 Plan 只读模式"
                } else {
                    "已退出 Plan，切回编码模式"
                };
                match card {
                    Some(c) => ChannelCardActionResult::with_card(CardToastType::Success, msg, c),
                    None => ChannelCardActionResult::toast(CardToastType::Success, msg),
                }
            }
            "approve_plan" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(CardToastType::Warning, "该任务已关闭");
                }
                if self
                    .summary_of(&ref_item)
                    .await
                    .is_some_and(|s| s.is_running)
                {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "任务正在运行中，请等待当前轮结束",
                    );
                }
                if let Err(err) = self
                    .set_mode_on_task(&ws, &ref_item, TaskInteractionMode::Auto)
                    .await
                {
                    return ChannelCardActionResult::toast(CardToastType::Error, err.message);
                }
                let ctrl = self.clone();
                let source_id = format!("approve-plan:{}:{}", ref_item.task_id, now_millis());
                tokio::spawn(async move {
                    ctrl.dispatch(
                        &ref_item,
                        "方案已确认，请严格按照 plan.md 开始实施。",
                        &source_id,
                        DispatchOptions {
                            note: Some("已批准方案，开始编码实施".to_string()),
                            resources: None,
                            expected_focus_epoch: None,
                            skill_name: None,
                            mode: Some(TaskInteractionMode::Auto),
                            slot: Some(ModelSlotScope::Lead),
                        },
                    )
                    .await;
                });
                ChannelCardActionResult::toast(CardToastType::Success, "已批准方案，开始实施")
            }
            "trigger_review" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(CardToastType::Warning, "该任务已关闭");
                }
                let ctrl = self.clone();
                let source_id = format!("review:{}:{}", ref_item.task_id, now_millis());
                tokio::spawn(async move {
                    ctrl.dispatch(
                        &ref_item,
                        "/review 审查改动",
                        &source_id,
                        DispatchOptions {
                            note: Some("发起异构代码审查".to_string()),
                            resources: None,
                            expected_focus_epoch: None,
                            skill_name: None,
                            mode: None,
                            slot: Some(ModelSlotScope::Review),
                        },
                    )
                    .await;
                });
                ChannelCardActionResult::toast(CardToastType::Info, "已发起代码审查")
            }
            "fix_review" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(CardToastType::Warning, "该任务已关闭");
                }
                let all_findings = state
                    .latest_review
                    .as_ref()
                    .and_then(|r| r.findings.as_deref())
                    .unwrap_or(&[]);
                let findings: Vec<_> = all_findings
                    .iter()
                    .filter(|f| f.disposition != Some(ReviewFindingDisposition::Waived))
                    .cloned()
                    .collect();
                if !all_findings.is_empty() && findings.is_empty() {
                    return ChannelCardActionResult::toast(
                        CardToastType::Info,
                        "当前审查问题均已忽略，无需修复",
                    );
                }
                if state.mode != TaskInteractionMode::Auto {
                    let _ = self
                        .set_mode_on_task(&ws, &ref_item, TaskInteractionMode::Auto)
                        .await;
                }
                let raw_prompt = format_review_fix_prompt(&findings);
                let prompt = if raw_prompt.trim().is_empty() {
                    "请修复最新代码审查中指出的问题。".to_string()
                } else {
                    raw_prompt
                };
                let ctrl = self.clone();
                let source_id = format!("fix-review:{}:{}", ref_item.task_id, now_millis());
                tokio::spawn(async move {
                    ctrl.dispatch(
                        &ref_item,
                        &prompt,
                        &source_id,
                        DispatchOptions {
                            note: Some("已交由主程模型修复审查发现".to_string()),
                            resources: None,
                            expected_focus_epoch: None,
                            skill_name: None,
                            mode: Some(TaskInteractionMode::Auto),
                            slot: Some(ModelSlotScope::Lead),
                        },
                    )
                    .await;
                });
                ChannelCardActionResult::toast(CardToastType::Info, "已交由主程模型修复审查问题")
            }
            "open_deliver" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let Some(ref_item) = self.resolve_task(&task_id, pid.as_deref()).await else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                let mode = match str_val("mode").as_str() {
                    "pr" => Some(DeliverCardMode::Pr),
                    "commit" => Some(DeliverCardMode::Commit),
                    "merge" => Some(DeliverCardMode::Merge),
                    _ => None,
                };
                let preserved_commit = if str_val("preserveCommit") == "true" {
                    self.get_failed_deliver_commit(&task_key(&ref_item))
                } else {
                    None
                };
                let ctrl = self.clone();
                tokio::spawn(async move {
                    match ctrl
                        .build_deliver_view(
                            &ref_item,
                            mode,
                            preserved_commit.as_deref(),
                            false,
                            None,
                            None,
                        )
                        .await
                    {
                        Ok(view) => {
                            let key = format!("deliver:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .send_message(
                                    view,
                                    &key,
                                    Some(&ref_item),
                                    OutboundKind::Info,
                                    None,
                                    None,
                                )
                                .await;
                        }
                        Err(err) => {
                            let key = format!("deliver-err:{}:{}", ref_item.task_id, now_millis());
                            let text = format!("{}\n{}", ctrl.header(&ref_item, None), err.message);
                            let _ = ctrl
                                .send_message(
                                    ChannelOutboundMessage::plain(text),
                                    &key,
                                    Some(&ref_item),
                                    OutboundKind::Info,
                                    None,
                                    None,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::toast(CardToastType::Info, "正在打开交付确认卡片…")
            }
            "deliver_suggest" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                let running_suggest = (normalize_task_ref_node_id(ws.node_id.as_deref())
                    == "local"
                    && self
                        .inner
                        .backend
                        .is_task_busy(&ref_item.root, &ref_item.task_id))
                    || self
                        .summary_of(&ref_item)
                        .await
                        .is_some_and(|s| s.is_running);
                if running_suggest {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "任务正在运行中，请等待当前轮结束后再操作",
                    );
                }
                let mode = match str_val("mode").as_str() {
                    "pr" => DeliverCardMode::Pr,
                    "commit" => DeliverCardMode::Commit,
                    _ => DeliverCardMode::Merge,
                };
                let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                let loading_card = DeliverCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: state.title.clone(),
                    index: self.task_index_of(&ref_item),
                    phase: DeliverCardPhase::Submitting,
                    mode,
                    branch_mode: None,
                    branch: state.worktree.branch.clone(),
                    base_branch: state.worktree.base_branch.clone(),
                    target_branch: None,
                    target_branch_checked_out_in: None,
                    files_changed: 0,
                    additions: 0,
                    deletions: 0,
                    behind_commits: None,
                    main_dirty: None,
                    main_dirty_files_count: None,
                    target_worktree_dirty: None,
                    target_worktree_dirty_files_count: None,
                    has_origin_remote: None,
                    remote_provider: None,
                    remote_repo: None,
                    checks_summary: None,
                    review_summary: None,
                    commit_message: state.title.clone(),
                    commit_hash: None,
                    suggested_by_ai: None,
                    existing_pr: None,
                    natural_intent_hint: None,
                    escape_token: None,
                    submitting_title: Some("正在生成提交信息…".to_string()),
                    status_message: Some(
                        "⏳ 正在分析当前改动并让 AI 生成提交信息，完成后将自动更新此卡片…"
                            .to_string(),
                    ),
                    can_push_after_merge: None,
                    can_sync_pr: None,
                    conflict_detected: None,
                    main_dirty_detected: None,
                    pr_url: None,
                    open_url,
                };
                let ctrl = self.clone();
                let card_msg_id = ctx.message_id.clone();
                let loading_for_bg = loading_card.clone();
                tokio::spawn(async move {
                    match ctrl
                        .inner
                        .backend
                        .suggest_delivery(
                            &ws,
                            &ref_item.task_id,
                            SuggestDeliveryBackendOptions {
                                target: None,
                                force: true,
                            },
                        )
                        .await
                    {
                        Ok(suggested) => {
                            ctrl.set_suggested_delivery(
                                task_key(&ref_item),
                                SuggestedDeliveryEntry {
                                    revision: state.revision,
                                    fingerprint: suggested.fingerprint.clone(),
                                    pr_body: suggested.pr_body.clone(),
                                },
                            );
                            let suggested_by_ai =
                                suggested.source == mgs_protocol::DeliverySuggestSource::Model;
                            match ctrl
                                .build_deliver_view(
                                    &ref_item,
                                    Some(mode),
                                    Some(&suggested.subject),
                                    suggested_by_ai,
                                    None,
                                    None,
                                )
                                .await
                            {
                                Ok(view) => {
                                    let key = format!(
                                        "deliver-suggest:{}:{}",
                                        ref_item.task_id,
                                        now_millis()
                                    );
                                    let _ = ctrl
                                        .patch_or_send(
                                            card_msg_id.as_deref(),
                                            view,
                                            &key,
                                            &ref_item,
                                            OutboundKind::Info,
                                        )
                                        .await;
                                }
                                Err(err) => {
                                    let fail_card = DeliverCardPayload {
                                        phase: DeliverCardPhase::Failed,
                                        status_message: Some(format!("❌ {}", err.message)),
                                        ..loading_for_bg
                                    };
                                    let key = format!(
                                        "deliver-suggest-err:{}:{}",
                                        ref_item.task_id,
                                        now_millis()
                                    );
                                    let _ = ctrl
                                        .patch_or_send(
                                            card_msg_id.as_deref(),
                                            ChannelOutboundMessage::with_card(
                                                format!(
                                                    "{}\n❌ {}",
                                                    ctrl.header(&ref_item, Some(&state)),
                                                    err.message
                                                ),
                                                ChannelCardPayload::Deliver(fail_card),
                                            ),
                                            &key,
                                            &ref_item,
                                            OutboundKind::Info,
                                        )
                                        .await;
                                }
                            }
                        }
                        Err(err) => {
                            let msg = err.message;
                            tracing::warn!(
                                task_id = %ref_item.task_id,
                                error = %msg,
                                "飞书 AI 生成提交信息失败"
                            );
                            let hint = format!("⚠️ {msg}");
                            let key = format!(
                                "deliver-suggest-err:{}:{}",
                                ref_item.task_id,
                                now_millis()
                            );
                            match ctrl
                                .build_deliver_view(
                                    &ref_item,
                                    Some(mode),
                                    None,
                                    false,
                                    Some(&hint),
                                    None,
                                )
                                .await
                            {
                                Ok(restored) => {
                                    let _ = ctrl
                                        .patch_or_send(
                                            card_msg_id.as_deref(),
                                            restored,
                                            &key,
                                            &ref_item,
                                            OutboundKind::Info,
                                        )
                                        .await;
                                }
                                Err(_) => {
                                    let fail_card = DeliverCardPayload {
                                        phase: DeliverCardPhase::Failed,
                                        status_message: Some(format!("❌ {msg}")),
                                        ..loading_for_bg
                                    };
                                    let _ = ctrl
                                        .patch_or_send(
                                            card_msg_id.as_deref(),
                                            ChannelOutboundMessage::with_card(
                                                format!(
                                                    "{}\n❌ {msg}",
                                                    ctrl.header(&ref_item, Some(&state))
                                                ),
                                                ChannelCardPayload::Deliver(fail_card),
                                            ),
                                            &key,
                                            &ref_item,
                                            OutboundKind::Info,
                                        )
                                        .await;
                                }
                            }
                        }
                    }
                });
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    "正在生成提交信息，完成后自动更新卡片…",
                    ChannelCardPayload::Deliver(loading_card),
                )
            }
            "deliver_sync_main" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(CardToastType::Warning, "该任务已关闭");
                }
                let running_sync_main = (normalize_task_ref_node_id(ws.node_id.as_deref())
                    == "local"
                    && self
                        .inner
                        .backend
                        .is_task_busy(&ref_item.root, &ref_item.task_id))
                    || self
                        .summary_of(&ref_item)
                        .await
                        .is_some_and(|s| s.is_running);
                if running_sync_main {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "任务正在运行中，请等待当前轮结束后再操作",
                    );
                }
                let mode = match str_val("mode").as_str() {
                    "pr" => DeliverCardMode::Pr,
                    "commit" => DeliverCardMode::Commit,
                    _ => DeliverCardMode::Merge,
                };
                let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                let syncing_card = DeliverCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: state.title.clone(),
                    index: self.task_index_of(&ref_item),
                    phase: DeliverCardPhase::Submitting,
                    mode,
                    branch_mode: None,
                    branch: state.worktree.branch.clone(),
                    base_branch: state.worktree.base_branch.clone(),
                    target_branch: None,
                    target_branch_checked_out_in: None,
                    files_changed: 0,
                    additions: 0,
                    deletions: 0,
                    behind_commits: None,
                    main_dirty: None,
                    main_dirty_files_count: None,
                    target_worktree_dirty: None,
                    target_worktree_dirty_files_count: None,
                    has_origin_remote: None,
                    remote_provider: None,
                    remote_repo: None,
                    checks_summary: None,
                    review_summary: None,
                    commit_message: state.title.clone(),
                    commit_hash: None,
                    suggested_by_ai: None,
                    existing_pr: None,
                    natural_intent_hint: None,
                    escape_token: None,
                    submitting_title: Some("正在同步最新主干…".to_string()),
                    status_message: Some(
                        "⏳ 正在将最新主干变更合入当前沙箱，完成后将自动刷新此卡片…".to_string(),
                    ),
                    can_push_after_merge: None,
                    can_sync_pr: None,
                    conflict_detected: None,
                    main_dirty_detected: None,
                    pr_url: None,
                    open_url,
                };
                let ctrl = self.clone();
                let card_msg_id = ctx.message_id.clone();
                let syncing_for_bg = syncing_card.clone();
                tokio::spawn(async move {
                    match ctrl
                        .inner
                        .backend
                        .sync_worktree_with_main(&ws, &ref_item.task_id)
                        .await
                    {
                        Ok(res) => {
                            if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                                (ctrl.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                                    root: ref_item.root.clone(),
                                    id: ref_item.task_id.clone(),
                                    project_updated: false,
                                });
                            }
                            if res.conflict {
                                let fail_card = DeliverCardPayload {
                                    phase: DeliverCardPhase::Failed,
                                    status_message: Some(format!("⚠️ {}", res.message)),
                                    conflict_detected: Some(true),
                                    ..syncing_for_bg
                                };
                                let key = format!(
                                    "deliver-sync-conflict:{}:{}",
                                    ref_item.task_id,
                                    now_millis()
                                );
                                let _ = ctrl
                                    .patch_or_send(
                                        card_msg_id.as_deref(),
                                        ChannelOutboundMessage::with_card(
                                            format!(
                                                "{}\n⚠️ {}",
                                                ctrl.header(&ref_item, Some(&state)),
                                                res.message
                                            ),
                                            ChannelCardPayload::Deliver(fail_card),
                                        ),
                                        &key,
                                        &ref_item,
                                        OutboundKind::Info,
                                    )
                                    .await;
                                return;
                            }
                            match ctrl
                                .build_deliver_view(&ref_item, Some(mode), None, false, None, None)
                                .await
                            {
                                Ok(refreshed) => {
                                    let key = format!(
                                        "deliver-sync-ok:{}:{}",
                                        ref_item.task_id,
                                        now_millis()
                                    );
                                    let _ = ctrl
                                        .patch_or_send(
                                            card_msg_id.as_deref(),
                                            refreshed,
                                            &key,
                                            &ref_item,
                                            OutboundKind::Info,
                                        )
                                        .await;
                                }
                                Err(err) => {
                                    let fail_card = DeliverCardPayload {
                                        phase: DeliverCardPhase::Failed,
                                        status_message: Some(format!("❌ {}", err.message)),
                                        ..syncing_for_bg
                                    };
                                    let key = format!(
                                        "deliver-sync-err:{}:{}",
                                        ref_item.task_id,
                                        now_millis()
                                    );
                                    let _ = ctrl
                                        .patch_or_send(
                                            card_msg_id.as_deref(),
                                            ChannelOutboundMessage::with_card(
                                                format!(
                                                    "{}\n❌ {}",
                                                    ctrl.header(&ref_item, Some(&state)),
                                                    err.message
                                                ),
                                                ChannelCardPayload::Deliver(fail_card),
                                            ),
                                            &key,
                                            &ref_item,
                                            OutboundKind::Info,
                                        )
                                        .await;
                                }
                            }
                        }
                        Err(err) => {
                            let msg = err.message;
                            tracing::warn!(
                                task_id = %ref_item.task_id,
                                error = %msg,
                                "飞书同步主干失败"
                            );
                            let fail_card = DeliverCardPayload {
                                phase: DeliverCardPhase::Failed,
                                status_message: Some(format!("❌ {msg}")),
                                ..syncing_for_bg
                            };
                            let key =
                                format!("deliver-sync-err:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n❌ {msg}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(fail_card),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    "正在同步最新主干…",
                    ChannelCardPayload::Deliver(syncing_card),
                )
            }
            "deliver_merge" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(CardToastType::Warning, "该任务已关闭");
                }
                if !state.worktree.enabled
                    || (state
                        .delivery
                        .as_ref()
                        .and_then(|d| d.pr.as_ref())
                        .is_some()
                        && state.worktree.path.is_none())
                {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "当前任务本地 Worktree 已释放，无法合入主干",
                    );
                }
                let running_merge = (normalize_task_ref_node_id(ws.node_id.as_deref()) == "local"
                    && self
                        .inner
                        .backend
                        .is_task_busy(&ref_item.root, &ref_item.task_id))
                    || self
                        .summary_of(&ref_item)
                        .await
                        .is_some_and(|s| s.is_running);
                if running_merge {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "任务正在运行中，请等待当前轮结束后再合入",
                    );
                }
                let push = str_val("push") == "true";
                let commit_message = {
                    let form = form_str("commitMessage");
                    if !form.is_empty() {
                        form
                    } else {
                        state.title.clone()
                    }
                };
                let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                let submitting_card = DeliverCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: state.title.clone(),
                    index: self.task_index_of(&ref_item),
                    phase: DeliverCardPhase::Submitting,
                    mode: DeliverCardMode::Merge,
                    branch_mode: None,
                    branch: state.worktree.branch.clone(),
                    base_branch: state.worktree.base_branch.clone(),
                    target_branch: None,
                    target_branch_checked_out_in: None,
                    files_changed: 0,
                    additions: 0,
                    deletions: 0,
                    behind_commits: None,
                    main_dirty: None,
                    main_dirty_files_count: None,
                    target_worktree_dirty: None,
                    target_worktree_dirty_files_count: None,
                    has_origin_remote: None,
                    remote_provider: None,
                    remote_repo: None,
                    checks_summary: None,
                    review_summary: None,
                    commit_message: commit_message.clone(),
                    commit_hash: None,
                    suggested_by_ai: None,
                    existing_pr: None,
                    natural_intent_hint: None,
                    escape_token: None,
                    submitting_title: None,
                    status_message: Some(if push {
                        "⏳ 正在 Squash 合入主干并推送至 origin…".to_string()
                    } else {
                        "⏳ 正在 Squash 合入本地主干…".to_string()
                    }),
                    can_push_after_merge: None,
                    can_sync_pr: None,
                    conflict_detected: None,
                    main_dirty_detected: None,
                    pr_url: None,
                    open_url,
                };
                let ctrl = self.clone();
                let card_msg_id = ctx.message_id.clone();
                let submitting_for_bg = submitting_card.clone();
                tokio::spawn(async move {
                    match ctrl
                        .inner
                        .backend
                        .merge_task_to_main(
                            &ws,
                            &ref_item.task_id,
                            MergeTaskBackendOptions {
                                commit_message: Some(commit_message.clone()),
                                push,
                                remote: None,
                            },
                        )
                        .await
                    {
                        Ok(res) => {
                            ctrl.delete_failed_deliver_commit(&task_key(&ref_item));
                            if same_task_ref(
                                ctrl.inner.store.state_snapshot().focus.as_ref(),
                                Some(&ref_item),
                            ) {
                                ctrl.focus(None, None);
                            }
                            if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                                (ctrl.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                                    root: ref_item.root.clone(),
                                    id: ref_item.task_id.clone(),
                                    project_updated: true,
                                });
                                let mut sibling_ids = HashSet::new();
                                for item in &res.cascade_results {
                                    if item.task_id != ref_item.task_id {
                                        sibling_ids.insert(item.task_id.clone());
                                    }
                                }
                                for active_id in ctrl
                                    .inner
                                    .backend
                                    .get_active_task_ids_for_root(&ref_item.root)
                                {
                                    if active_id != ref_item.task_id {
                                        sibling_ids.insert(active_id);
                                    }
                                }
                                for sibling_id in sibling_ids {
                                    (ctrl.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                                        root: ref_item.root.clone(),
                                        id: sibling_id,
                                        project_updated: false,
                                    });
                                }
                            }
                            let d = res.delivery;
                            let branch = d
                                .target_branch
                                .clone()
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| "main".to_string());
                            let hash = d
                                .short_hash
                                .clone()
                                .or_else(|| {
                                    d.commit_hash
                                        .as_deref()
                                        .map(|h| h.chars().take(8).collect())
                                })
                                .unwrap_or_default();
                            let remote_name = d
                                .push_remote
                                .as_deref()
                                .filter(|s| !s.is_empty())
                                .unwrap_or("origin");
                            if push && d.pushed_to_remote == Some(false) {
                                let push_err = d.push_error.as_deref().unwrap_or("未知错误");
                                let status_msg = format!(
                                    "⚠️ 已合入本地 `{branch}`（`{hash}`）并清理 Worktree，但推送至 `{remote_name}` 失败：{push_err}"
                                );
                                let partial_card = DeliverCardPayload {
                                    phase: DeliverCardPhase::PartialPushFailed,
                                    base_branch: Some(branch),
                                    files_changed: d.files_count.unwrap_or(0),
                                    has_origin_remote: Some(true),
                                    commit_hash: d.commit_hash,
                                    status_message: Some(status_msg.clone()),
                                    ..submitting_for_bg
                                };
                                let key = format!(
                                    "deliver-merge-partial:{}:{}",
                                    ref_item.task_id,
                                    now_millis()
                                );
                                let _ = ctrl
                                    .patch_or_send(
                                        card_msg_id.as_deref(),
                                        ChannelOutboundMessage::with_card(
                                            format!(
                                                "{}\n{status_msg}",
                                                ctrl.header(&ref_item, Some(&state))
                                            ),
                                            ChannelCardPayload::Deliver(partial_card),
                                        ),
                                        &key,
                                        &ref_item,
                                        OutboundKind::Info,
                                    )
                                    .await;
                                return;
                            }
                            let status_msg = if push && d.pushed_to_remote == Some(true) {
                                format!(
                                    "✅ 已合入 `{branch}`（`{hash}`）并推送至 `{remote_name}/{branch}`，Worktree 已清理，任务已关闭。"
                                )
                            } else {
                                format!(
                                    "✅ 已合入本地 `{branch}`（`{hash}`），Worktree 已清理，任务已关闭。"
                                )
                            };
                            let diff_after = if !push {
                                ctrl.inner
                                    .backend
                                    .get_task_diff(&ws, &ref_item.task_id)
                                    .await
                                    .ok()
                            } else {
                                None
                            };
                            let can_push_after_merge =
                                !push && resolve_has_origin_remote(diff_after.as_ref());
                            let done_card = DeliverCardPayload {
                                phase: DeliverCardPhase::Succeeded,
                                base_branch: Some(branch),
                                files_changed: d.files_count.unwrap_or(0),
                                can_push_after_merge: Some(can_push_after_merge),
                                commit_hash: d.commit_hash,
                                status_message: Some(status_msg.clone()),
                                ..submitting_for_bg
                            };
                            let key =
                                format!("deliver-merge-ok:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n{status_msg}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(done_card),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                        Err(err) => {
                            let reason = err.message;
                            let conflict_detected = is_conflict_reason(&reason);
                            let main_dirty_detected = is_main_dirty_reason(&reason);
                            if !commit_message.trim().is_empty() {
                                ctrl.set_failed_deliver_commit(
                                    task_key(&ref_item),
                                    commit_message.trim().to_string(),
                                );
                            }
                            let latest_diff = if main_dirty_detected {
                                ctrl.inner
                                    .backend
                                    .get_task_diff(&ws, &ref_item.task_id)
                                    .await
                                    .ok()
                            } else {
                                None
                            };
                            let fail_remote_provider = latest_diff
                                .as_ref()
                                .and_then(|d| d.remote_provider)
                                .or_else(|| {
                                    state
                                        .delivery
                                        .as_ref()
                                        .and_then(|d| d.pr.as_ref().map(|p| p.provider))
                                });
                            let fail_remote_repo = latest_diff
                                .as_ref()
                                .and_then(|d| d.remote_repo.clone())
                                .or_else(|| {
                                    state
                                        .delivery
                                        .as_ref()
                                        .and_then(|d| d.pr.as_ref().map(|p| p.repo.clone()))
                                });
                            let fail_has_origin_remote =
                                resolve_has_origin_remote(latest_diff.as_ref());
                            let can_guide_pr =
                                fail_remote_provider.is_some() && fail_has_origin_remote;
                            let fail_status_message = if main_dirty_detected && can_guide_pr {
                                format!(
                                    "❌ {reason}\n\n可改为「推送并创建 PR」（在独立 Worktree 执行，不受主仓库未提交改动影响）。"
                                )
                            } else {
                                format!("❌ {reason}")
                            };
                            let existing_pr = state
                                .delivery
                                .as_ref()
                                .and_then(|d| d.pr.as_ref())
                                .map(|pr| DeliverCardExistingPr {
                                    number: pr.number,
                                    url: pr.url.clone(),
                                    state: pr_state_str(pr.state).to_string(),
                                    title: Some(pr.title.clone()),
                                });
                            let fail_card = DeliverCardPayload {
                                phase: DeliverCardPhase::Failed,
                                status_message: Some(fail_status_message.clone()),
                                conflict_detected: Some(conflict_detected),
                                main_dirty_detected: Some(main_dirty_detected),
                                has_origin_remote: Some(fail_has_origin_remote),
                                remote_provider: fail_remote_provider,
                                remote_repo: fail_remote_repo,
                                existing_pr,
                                ..submitting_for_bg
                            };
                            let key =
                                format!("deliver-merge-fail:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n{fail_status_message}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(fail_card),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    if push {
                        "正在合入并推送…"
                    } else {
                        "正在合入目标分支…"
                    },
                    ChannelCardPayload::Deliver(submitting_card),
                )
            }
            "deliver_commit" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(CardToastType::Warning, "该任务已关闭");
                }
                if !state.worktree.enabled || state.worktree.path.is_none() {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "当前任务本地 Worktree 已释放，无法提交到分支",
                    );
                }
                let running_commit = (normalize_task_ref_node_id(ws.node_id.as_deref()) == "local"
                    && self
                        .inner
                        .backend
                        .is_task_busy(&ref_item.root, &ref_item.task_id))
                    || self
                        .summary_of(&ref_item)
                        .await
                        .is_some_and(|s| s.is_running);
                if running_commit {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "任务正在运行中，请等待当前轮结束后再提交",
                    );
                }
                let push = str_val("push") == "true";
                let release_local_worktree = str_val("release") != "false";
                let commit_message = {
                    let form = form_str("commitMessage");
                    if !form.is_empty() {
                        form
                    } else {
                        state.title.clone()
                    }
                };
                let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                let branch_name = state
                    .worktree
                    .branch
                    .clone()
                    .or_else(|| state.worktree.base_branch.clone())
                    .unwrap_or_else(|| "branch".to_string());
                let submitting_card = DeliverCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: state.title.clone(),
                    index: self.task_index_of(&ref_item),
                    phase: DeliverCardPhase::Submitting,
                    mode: DeliverCardMode::Commit,
                    branch_mode: Some(TaskBranchMode::Attach),
                    branch: state.worktree.branch.clone(),
                    base_branch: state.worktree.base_branch.clone(),
                    target_branch: Some(branch_name.clone()),
                    target_branch_checked_out_in: None,
                    files_changed: 0,
                    additions: 0,
                    deletions: 0,
                    behind_commits: None,
                    main_dirty: None,
                    main_dirty_files_count: None,
                    target_worktree_dirty: None,
                    target_worktree_dirty_files_count: None,
                    has_origin_remote: None,
                    remote_provider: None,
                    remote_repo: None,
                    checks_summary: None,
                    review_summary: None,
                    commit_message: commit_message.clone(),
                    commit_hash: None,
                    suggested_by_ai: None,
                    existing_pr: None,
                    natural_intent_hint: None,
                    escape_token: None,
                    submitting_title: None,
                    status_message: Some(if push {
                        format!("⏳ 正在提交到分支 `{branch_name}` 并推送至 origin…")
                    } else {
                        format!("⏳ 正在提交到本地分支 `{branch_name}`…")
                    }),
                    can_push_after_merge: None,
                    can_sync_pr: None,
                    conflict_detected: None,
                    main_dirty_detected: None,
                    pr_url: None,
                    open_url,
                };
                let ctrl = self.clone();
                let card_msg_id = ctx.message_id.clone();
                let submitting_for_bg = submitting_card.clone();
                let branch_name_bg = branch_name.clone();
                tokio::spawn(async move {
                    match ctrl
                        .inner
                        .backend
                        .commit_task_attached_branch(
                            &ws,
                            &ref_item.task_id,
                            CommitBranchBackendOptions {
                                commit_message: Some(commit_message),
                                push,
                                remote: None,
                                release_local_worktree: Some(release_local_worktree),
                            },
                        )
                        .await
                    {
                        Ok(res) => {
                            ctrl.delete_failed_deliver_commit(&task_key(&ref_item));
                            if release_local_worktree
                                && same_task_ref(
                                    ctrl.inner.store.state_snapshot().focus.as_ref(),
                                    Some(&ref_item),
                                )
                            {
                                ctrl.focus(None, None);
                            }
                            if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                                (ctrl.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                                    root: ref_item.root.clone(),
                                    id: ref_item.task_id.clone(),
                                    project_updated: true,
                                });
                            }
                            let d = res.delivery;
                            let branch = d
                                .target_branch
                                .clone()
                                .filter(|s| !s.is_empty())
                                .unwrap_or(branch_name_bg);
                            let hash = d
                                .short_hash
                                .clone()
                                .or_else(|| {
                                    d.commit_hash
                                        .as_deref()
                                        .map(|h| h.chars().take(8).collect())
                                })
                                .unwrap_or_default();
                            let remote_name = d
                                .push_remote
                                .as_deref()
                                .filter(|s| !s.is_empty())
                                .unwrap_or("origin");
                            if push && d.pushed_to_remote == Some(false) {
                                let push_err = d.push_error.as_deref().unwrap_or("未知错误");
                                let status_msg = format!(
                                    "⚠️ 已提交到本地分支 `{branch}`（`{hash}`），但推送至 `{remote_name}` 失败：{push_err}"
                                );
                                let key = format!(
                                    "deliver-commit-partial:{}:{}",
                                    ref_item.task_id,
                                    now_millis()
                                );
                                let _ = ctrl
                                    .patch_or_send(
                                        card_msg_id.as_deref(),
                                        ChannelOutboundMessage::with_card(
                                            format!(
                                                "{}\n{status_msg}",
                                                ctrl.header(&ref_item, Some(&state))
                                            ),
                                            ChannelCardPayload::Deliver(DeliverCardPayload {
                                                phase: DeliverCardPhase::PartialPushFailed,
                                                target_branch: Some(branch),
                                                files_changed: d.files_count.unwrap_or(0),
                                                has_origin_remote: Some(true),
                                                commit_hash: d.commit_hash,
                                                status_message: Some(status_msg),
                                                ..submitting_for_bg
                                            }),
                                        ),
                                        &key,
                                        &ref_item,
                                        OutboundKind::Info,
                                    )
                                    .await;
                                return;
                            }
                            let release_suffix = if release_local_worktree {
                                "，Worktree 已释放，任务已关闭"
                            } else {
                                ""
                            };
                            let status_msg = if push && d.pushed_to_remote == Some(true) {
                                format!(
                                    "✅ 已提交到分支 `{branch}`（`{hash}`）并推送至 `{remote_name}/{branch}`{release_suffix}。"
                                )
                            } else {
                                format!(
                                    "✅ 已提交到本地分支 `{branch}`（`{hash}`）{release_suffix}。"
                                )
                            };
                            let diff_after = if !push {
                                ctrl.inner
                                    .backend
                                    .get_task_diff(&ws, &ref_item.task_id)
                                    .await
                                    .ok()
                            } else {
                                None
                            };
                            let can_push_after_merge =
                                !push && resolve_has_origin_remote(diff_after.as_ref());
                            let key =
                                format!("deliver-commit-ok:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n{status_msg}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(DeliverCardPayload {
                                            phase: DeliverCardPhase::Succeeded,
                                            target_branch: Some(branch),
                                            files_changed: d.files_count.unwrap_or(0),
                                            can_push_after_merge: Some(can_push_after_merge),
                                            commit_hash: d.commit_hash,
                                            status_message: Some(status_msg),
                                            ..submitting_for_bg
                                        }),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                        Err(err) => {
                            let reason = err.message;
                            let key = format!(
                                "deliver-commit-fail:{}:{}",
                                ref_item.task_id,
                                now_millis()
                            );
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n❌ {reason}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(DeliverCardPayload {
                                            phase: DeliverCardPhase::Failed,
                                            status_message: Some(format!("❌ {reason}")),
                                            ..submitting_for_bg
                                        }),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    if push {
                        format!("正在提交并推送 {branch_name}…")
                    } else {
                        format!("正在提交到 {branch_name}…")
                    },
                    ChannelCardPayload::Deliver(submitting_card),
                )
            }
            "deliver_push_retry" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                let card_commit_hash = str_val("commitHash");
                let state_commit_hash = state.delivery.as_ref().and_then(|d| d.commit_hash.clone());
                if !card_commit_hash.is_empty()
                    && state_commit_hash
                        .as_deref()
                        .is_some_and(|h| h != card_commit_hash)
                {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "该卡片对应的交付提交已过期，请重新发送 /deliver 查看最新状态",
                    );
                }
                let expected_commit_hash = if !card_commit_hash.is_empty() {
                    Some(card_commit_hash)
                } else {
                    state_commit_hash
                };
                let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                let branch = state
                    .delivery
                    .as_ref()
                    .and_then(|d| d.target_branch.clone())
                    .or_else(|| state.worktree.base_branch.clone())
                    .unwrap_or_else(|| "main".to_string());
                let card_mode = if state
                    .delivery
                    .as_ref()
                    .is_some_and(|d| d.mode == TaskDeliveryMode::BranchCommit)
                {
                    DeliverCardMode::Commit
                } else {
                    DeliverCardMode::Merge
                };
                let submitting_card = DeliverCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: state.title.clone(),
                    index: self.task_index_of(&ref_item),
                    phase: DeliverCardPhase::Submitting,
                    mode: card_mode,
                    branch_mode: state.worktree.branch_mode,
                    branch: state.worktree.branch.clone(),
                    base_branch: Some(branch.clone()),
                    target_branch: Some(branch.clone()),
                    target_branch_checked_out_in: None,
                    files_changed: state
                        .delivery
                        .as_ref()
                        .and_then(|d| d.files_count)
                        .unwrap_or(0),
                    additions: 0,
                    deletions: 0,
                    behind_commits: None,
                    main_dirty: None,
                    main_dirty_files_count: None,
                    target_worktree_dirty: None,
                    target_worktree_dirty_files_count: None,
                    has_origin_remote: None,
                    remote_provider: None,
                    remote_repo: None,
                    checks_summary: None,
                    review_summary: None,
                    commit_message: state
                        .delivery
                        .as_ref()
                        .and_then(|d| d.commit_message.clone())
                        .unwrap_or_else(|| state.title.clone()),
                    commit_hash: expected_commit_hash.clone(),
                    suggested_by_ai: None,
                    existing_pr: None,
                    natural_intent_hint: None,
                    escape_token: None,
                    submitting_title: None,
                    status_message: Some(format!("⏳ 正在推送 `{branch}` 到 origin…")),
                    can_push_after_merge: None,
                    can_sync_pr: None,
                    conflict_detected: None,
                    main_dirty_detected: None,
                    pr_url: None,
                    open_url,
                };
                let ctrl = self.clone();
                let card_msg_id = ctx.message_id.clone();
                let submitting_for_bg = submitting_card.clone();
                tokio::spawn(async move {
                    match ctrl
                        .inner
                        .backend
                        .push_task_delivery(
                            &ws,
                            &ref_item.task_id,
                            PushDeliveryBackendOptions {
                                remote: None,
                                expected_commit_hash,
                            },
                        )
                        .await
                    {
                        Ok(res) => {
                            if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                                (ctrl.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                                    root: ref_item.root.clone(),
                                    id: ref_item.task_id.clone(),
                                    project_updated: true,
                                });
                            }
                            let d = res.delivery;
                            let pushed_branch = d.target_branch.as_deref().unwrap_or(&branch);
                            let short_hash = d.short_hash.as_deref().unwrap_or("");
                            let remote_name = d.push_remote.as_deref().unwrap_or("origin");
                            let status_msg = format!(
                                "✅ 已推送 `{pushed_branch}`（`{short_hash}`）至 `{remote_name}`。"
                            );
                            let key =
                                format!("deliver-push-ok:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n{status_msg}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(DeliverCardPayload {
                                            phase: DeliverCardPhase::Succeeded,
                                            commit_hash: d
                                                .commit_hash
                                                .or(submitting_for_bg.commit_hash),
                                            status_message: Some(status_msg),
                                            ..submitting_for_bg
                                        }),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                        Err(err) => {
                            let is_stale = err.code == MangosteenErrorCode::RevisionConflict;
                            let reason = err.message;
                            let status_msg = if is_stale {
                                format!("❌ {reason}")
                            } else {
                                format!("⚠️ 推送 `{branch}` 失败：{reason}")
                            };
                            let key =
                                format!("deliver-push-fail:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n{status_msg}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(DeliverCardPayload {
                                            phase: if is_stale {
                                                DeliverCardPhase::Failed
                                            } else {
                                                DeliverCardPhase::PartialPushFailed
                                            },
                                            has_origin_remote: Some(!is_stale),
                                            status_message: Some(status_msg),
                                            ..submitting_for_bg
                                        }),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    "正在推送至 origin…",
                    ChannelCardPayload::Deliver(submitting_card),
                )
            }
            "deliver_pr" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.status == TaskStatus::Closed {
                    return ChannelCardActionResult::toast(CardToastType::Warning, "该任务已关闭");
                }
                if !state.worktree.enabled
                    || (state
                        .delivery
                        .as_ref()
                        .and_then(|d| d.pr.as_ref())
                        .is_some()
                        && state.worktree.path.is_none())
                {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "当前任务本地 Worktree 已释放，无法推送或更新 PR",
                    );
                }
                let running_pr = (normalize_task_ref_node_id(ws.node_id.as_deref()) == "local"
                    && self
                        .inner
                        .backend
                        .is_task_busy(&ref_item.root, &ref_item.task_id))
                    || self
                        .summary_of(&ref_item)
                        .await
                        .is_some_and(|s| s.is_running);
                if running_pr {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "任务正在运行中，请等待当前轮结束后再操作",
                    );
                }
                let commit_message = {
                    let form = form_str("commitMessage");
                    if !form.is_empty() {
                        form
                    } else {
                        state.title.clone()
                    }
                };
                let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                let submitting_card = DeliverCardPayload {
                    project_id: ws.id.clone(),
                    workspace_name: Self::workspace_label(&ws),
                    task_id: ref_item.task_id.clone(),
                    title: state.title.clone(),
                    index: self.task_index_of(&ref_item),
                    phase: DeliverCardPhase::Submitting,
                    mode: DeliverCardMode::Pr,
                    branch_mode: None,
                    branch: state.worktree.branch.clone(),
                    base_branch: state.worktree.base_branch.clone(),
                    target_branch: None,
                    target_branch_checked_out_in: None,
                    files_changed: 0,
                    additions: 0,
                    deletions: 0,
                    behind_commits: None,
                    main_dirty: None,
                    main_dirty_files_count: None,
                    target_worktree_dirty: None,
                    target_worktree_dirty_files_count: None,
                    has_origin_remote: None,
                    remote_provider: None,
                    remote_repo: None,
                    checks_summary: None,
                    review_summary: None,
                    commit_message: commit_message.clone(),
                    commit_hash: None,
                    suggested_by_ai: None,
                    existing_pr: None,
                    natural_intent_hint: None,
                    escape_token: None,
                    submitting_title: None,
                    status_message: Some("⏳ 正在推送分支并创建 / 更新 PR…".to_string()),
                    can_push_after_merge: None,
                    can_sync_pr: None,
                    conflict_detected: None,
                    main_dirty_detected: None,
                    pr_url: None,
                    open_url,
                };
                let ctrl = self.clone();
                let card_msg_id = ctx.message_id.clone();
                let submitting_for_bg = submitting_card.clone();
                tokio::spawn(async move {
                    let is_existing_open_pr = state
                        .delivery
                        .as_ref()
                        .and_then(|d| d.pr.as_ref())
                        .is_some_and(|p| p.state == PrState::Open);
                    let mut new_pr_body: Option<String> = None;
                    if !is_existing_open_pr {
                        let cached = ctrl.get_suggested_delivery(&task_key(&ref_item));
                        let diff = ctrl
                            .inner
                            .backend
                            .get_task_diff(&ws, &ref_item.task_id)
                            .await
                            .ok();
                        let review = diff.as_ref().and_then(|df| {
                            let tip = df
                                .current_base_branch_head
                                .as_ref()
                                .and_then(|o| o.as_deref());
                            select_review(
                                &state,
                                df.observation.fingerprint.as_deref(),
                                tip,
                                Some(df.base_head.as_deref()),
                            )
                        });
                        if let Some((rev, fp, pr_body)) = cached
                            && !pr_body.trim().is_empty()
                            && rev == state.revision
                            && fp.is_some()
                            && fp.as_deref()
                                == diff
                                    .as_ref()
                                    .and_then(|df| df.observation.fingerprint.as_deref())
                            && review.map(|r| r.id.as_str())
                                == state.latest_review.as_ref().map(|r| r.id.as_str())
                        {
                            new_pr_body = Some(pr_body.trim().to_string());
                        } else if let Some(df) = diff.as_ref() {
                            let fp = df.observation.fingerprint.as_deref();
                            let checks_match = fp.is_some_and(|f| {
                                state
                                    .latest_checks
                                    .as_ref()
                                    .and_then(|c| c.code_tree_hash.as_deref())
                                    == Some(f)
                            });
                            let review_match = fp.is_some_and(|f| {
                                review.and_then(|r| r.reviewed_code_tree_hash.as_deref()) == Some(f)
                            });
                            let checks = if checks_match {
                                state.latest_checks.as_ref().map(|lc| {
                                    lc.results
                                        .iter()
                                        .map(|r| DeliveryVerificationCheckSignal {
                                            name: r.name.clone(),
                                            passed: r.passed,
                                            skipped: r.skipped,
                                            skip_reason: r.skip_reason.clone(),
                                            cancelled: r.cancelled,
                                            timed_out: Some(r.timed_out),
                                        })
                                        .collect::<Vec<_>>()
                                })
                            } else {
                                None
                            };
                            let review_sig = if review_match {
                                review.map(|r| DeliveryVerificationReviewSignal {
                                    verdict: match r.verdict {
                                        mgs_protocol::ReviewVerdict::Pass => "pass",
                                        mgs_protocol::ReviewVerdict::Concern => "concern",
                                        mgs_protocol::ReviewVerdict::Block => "block",
                                    }
                                    .to_string(),
                                    summary: Some(r.summary.clone()),
                                })
                            } else {
                                None
                            };
                            let verification = DeliveryVerificationSignal {
                                checks,
                                review: review_sig,
                            };
                            let fallback = build_fallback_delivery_text(
                                &commit_message,
                                &df.observation.files,
                                df.diff_stats,
                                Some(&verification),
                            );
                            if !fallback.pr_body.trim().is_empty() {
                                new_pr_body = Some(fallback.pr_body.trim().to_string());
                            }
                        }
                    }

                    match ctrl
                        .inner
                        .backend
                        .create_task_pr(
                            &ws,
                            &ref_item.task_id,
                            CreatePrBackendOptions {
                                commit_message: Some(commit_message.clone()),
                                pr_title: Some(commit_message),
                                pr_body: new_pr_body,
                                base_branch: None,
                                release_local_worktree: false,
                            },
                        )
                        .await
                    {
                        Ok(res) => {
                            ctrl.delete_failed_deliver_commit(&task_key(&ref_item));
                            if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                                (ctrl.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                                    root: ref_item.root.clone(),
                                    id: ref_item.task_id.clone(),
                                    project_updated: false,
                                });
                            }
                            let status_msg = format!(
                                "✅ PR #{} 已就绪：{}\n{}",
                                res.pr.number, res.pr.title, res.pr.url
                            );
                            let key =
                                format!("deliver-pr-ok:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n{status_msg}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(DeliverCardPayload {
                                            phase: DeliverCardPhase::Succeeded,
                                            files_changed: res.delivery.files_count.unwrap_or(0),
                                            pr_url: Some(res.pr.url),
                                            status_message: Some(status_msg),
                                            ..submitting_for_bg
                                        }),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                        Err(err) => {
                            let reason = err.message;
                            let key =
                                format!("deliver-pr-fail:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n❌ {reason}",
                                            ctrl.header(&ref_item, Some(&state))
                                        ),
                                        ChannelCardPayload::Deliver(DeliverCardPayload {
                                            phase: DeliverCardPhase::Failed,
                                            status_message: Some(format!("❌ {reason}")),
                                            ..submitting_for_bg
                                        }),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    "正在推送分支并创建 PR…",
                    ChannelCardPayload::Deliver(submitting_card),
                )
            }
            "deliver_sync_pr" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                let ctrl = self.clone();
                tokio::spawn(async move {
                    match ctrl
                        .inner
                        .backend
                        .sync_task_pr(&ws, &ref_item.task_id)
                        .await
                    {
                        Ok(res) => {
                            if res.merged
                                && same_task_ref(
                                    ctrl.inner.store.state_snapshot().focus.as_ref(),
                                    Some(&ref_item),
                                )
                            {
                                ctrl.focus(None, None);
                            }
                            if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                                (ctrl.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                                    root: ref_item.root.clone(),
                                    id: ref_item.task_id.clone(),
                                    project_updated: false,
                                });
                            }
                            let summary = if res.merged {
                                if res.cleaned_worktree {
                                    format!(
                                        "✅ PR #{} 已合并，本地 Worktree 已自动清理，任务已关闭。",
                                        res.pr.number
                                    )
                                } else if res.retained_worktree == Some(true) {
                                    format!(
                                        "✅ PR #{} 已合并（本地 Worktree 仍有未提交或新提交改动，已保留）。",
                                        res.pr.number
                                    )
                                } else {
                                    format!("✅ PR #{} 已合并。", res.pr.number)
                                }
                            } else {
                                let ci = res
                                    .pr
                                    .ci_status
                                    .map(|c| format!(" · CI: {}", ci_status_str(c)))
                                    .unwrap_or_default();
                                format!(
                                    "PR #{} 当前状态：{}{ci}",
                                    res.pr.number,
                                    pr_state_str(res.pr.state)
                                )
                            };
                            let key = format!("sync-pr:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .send_message(
                                    ChannelOutboundMessage::plain(format!(
                                        "{}\n{summary}",
                                        ctrl.header(&ref_item, Some(&state))
                                    )),
                                    &key,
                                    Some(&ref_item),
                                    OutboundKind::Info,
                                    None,
                                    None,
                                )
                                .await;
                        }
                        Err(err) => {
                            let key = format!("sync-pr-err:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .send_message(
                                    ChannelOutboundMessage::plain(format!(
                                        "{}\n❌ {}",
                                        ctrl.header(&ref_item, Some(&state)),
                                        err.message
                                    )),
                                    &key,
                                    Some(&ref_item),
                                    OutboundKind::Info,
                                    None,
                                    None,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::toast(CardToastType::Info, "正在同步 PR 状态…")
            }
            "deliver_resolve_conflict" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                if state.mode != TaskInteractionMode::Auto {
                    let _ = self
                        .set_mode_on_task(&ws, &ref_item, TaskInteractionMode::Auto)
                        .await;
                }
                let ctrl = self.clone();
                let source_id = format!("resolve-conflict:{}:{}", ref_item.task_id, now_millis());
                tokio::spawn(async move {
                    ctrl.dispatch(
                        &ref_item,
                        "合入主干时检测到冲突，请将最新主干同步/合并到当前分支，解决全部冲突并运行相关测试验证。",
                        &source_id,
                        DispatchOptions {
                            note: Some("交由主程解决合并冲突".to_string()),
                            resources: None,
                            expected_focus_epoch: None,
                            skill_name: None,
                            mode: Some(TaskInteractionMode::Auto),
                            slot: Some(ModelSlotScope::Lead),
                        },
                    )
                    .await;
                });
                ChannelCardActionResult::toast(CardToastType::Info, "已交由主程解决冲突")
            }
            "deliver_escape_chat" => {
                let token = str_val("token");
                let entry = if !token.is_empty() {
                    self.take_escape_text(&token)
                } else {
                    None
                };
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = match entry.as_ref() {
                    Some(e) => Some(e.ref_item.clone()),
                    None => self.resolve_task(&task_id, pid.as_deref()).await,
                };
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state), Some(entry)) =
                    (ref_item, ws, state, entry)
                else {
                    return ChannelCardActionResult::toast(
                        CardToastType::Info,
                        "该逃生请求已过期，请重新发送消息",
                    );
                };
                let ctrl = self.clone();
                let ref_bg = ref_item.clone();
                let source_id = format!("escape:{}:{}", ref_item.task_id, now_millis());
                tokio::spawn(async move {
                    ctrl.dispatch(
                        &ref_bg,
                        &entry.text,
                        &source_id,
                        DispatchOptions {
                            note: None,
                            resources: None,
                            expected_focus_epoch: None,
                            skill_name: None,
                            mode: None,
                            slot: Some(ModelSlotScope::Lead),
                        },
                    )
                    .await;
                });
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    "已作为普通对话发送给 AI",
                    ChannelCardPayload::Deliver(DeliverCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: ref_item.task_id.clone(),
                        title: state.title.clone(),
                        index: self.task_index_of(&ref_item),
                        phase: DeliverCardPhase::Cancelled,
                        mode: DeliverCardMode::Merge,
                        branch_mode: None,
                        branch: None,
                        base_branch: None,
                        target_branch: None,
                        target_branch_checked_out_in: None,
                        files_changed: 0,
                        additions: 0,
                        deletions: 0,
                        behind_commits: None,
                        main_dirty: None,
                        main_dirty_files_count: None,
                        target_worktree_dirty: None,
                        target_worktree_dirty_files_count: None,
                        has_origin_remote: None,
                        remote_provider: None,
                        remote_repo: None,
                        checks_summary: None,
                        review_summary: None,
                        commit_message: state.title,
                        commit_hash: None,
                        suggested_by_ai: None,
                        existing_pr: None,
                        natural_intent_hint: None,
                        escape_token: None,
                        submitting_title: None,
                        status_message: Some("已转作普通对话发送给 AI。".to_string()),
                        can_push_after_merge: None,
                        can_sync_pr: None,
                        conflict_detected: None,
                        main_dirty_detected: None,
                        pr_url: None,
                        open_url: None,
                    }),
                )
            }
            "deliver_cancel" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Info, "已取消交付");
                };
                self.delete_failed_deliver_commit(&task_key(&ref_item));
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    "已取消交付",
                    ChannelCardPayload::Deliver(DeliverCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: ref_item.task_id.clone(),
                        title: state.title.clone(),
                        index: self.task_index_of(&ref_item),
                        phase: DeliverCardPhase::Cancelled,
                        mode: DeliverCardMode::Merge,
                        branch_mode: None,
                        branch: None,
                        base_branch: None,
                        target_branch: None,
                        target_branch_checked_out_in: None,
                        files_changed: 0,
                        additions: 0,
                        deletions: 0,
                        behind_commits: None,
                        main_dirty: None,
                        main_dirty_files_count: None,
                        target_worktree_dirty: None,
                        target_worktree_dirty_files_count: None,
                        has_origin_remote: None,
                        remote_provider: None,
                        remote_repo: None,
                        checks_summary: None,
                        review_summary: None,
                        commit_message: state.title,
                        commit_hash: None,
                        suggested_by_ai: None,
                        existing_pr: None,
                        natural_intent_hint: None,
                        escape_token: None,
                        submitting_title: None,
                        status_message: Some(
                            "⏹ 已取消交付，任务与 Worktree 保持原状。".to_string(),
                        ),
                        can_push_after_merge: None,
                        can_sync_pr: None,
                        conflict_detected: None,
                        main_dirty_detected: None,
                        pr_url: None,
                        open_url: None,
                    }),
                )
            }
            "open_promote" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let (Some(ref_item), Some(ws)) = (ref_item, ws) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                if !self.is_general_workspace(Some(&ws)) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "仅支持将通用会话转入项目",
                    );
                }
                if str_val("inplace") == "1" {
                    return match self.build_promote_view(&ref_item, None).await {
                        Ok(view) => match view.card {
                            Some(c) => ChannelCardActionResult::with_card(
                                CardToastType::Info,
                                "请选择目标项目",
                                c,
                            ),
                            None => ChannelCardActionResult::toast(
                                CardToastType::Info,
                                "请选择目标项目",
                            ),
                        },
                        Err(err) => {
                            ChannelCardActionResult::toast(CardToastType::Error, err.message)
                        }
                    };
                }
                let ctrl = self.clone();
                tokio::spawn(async move {
                    match ctrl.build_promote_view(&ref_item, None).await {
                        Ok(view) => {
                            let key = format!("promote:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .send_message(
                                    view,
                                    &key,
                                    Some(&ref_item),
                                    OutboundKind::Info,
                                    None,
                                    None,
                                )
                                .await;
                        }
                        Err(err) => {
                            let key = format!("promote-err:{}:{}", ref_item.task_id, now_millis());
                            let text = format!("{}\n{}", ctrl.header(&ref_item, None), err.message);
                            let _ = ctrl
                                .send_message(
                                    ChannelOutboundMessage::plain(text),
                                    &key,
                                    Some(&ref_item),
                                    OutboundKind::Info,
                                    None,
                                    None,
                                )
                                .await;
                        }
                    }
                });
                ChannelCardActionResult::toast(CardToastType::Info, "正在打开转入项目卡片…")
            }
            "toggle_promote_close" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let (Some(ref_item), Some(ws)) = (ref_item, ws) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                if !self.is_general_workspace(Some(&ws)) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "仅支持将通用会话转入项目",
                    );
                }
                let close_source = str_val("closeSource") == "true";
                match self.build_promote_view(&ref_item, Some(close_source)).await {
                    Ok(view) => {
                        let effective_close = match view.card.as_ref() {
                            Some(ChannelCardPayload::Promote(p)) => p.close_source,
                            _ => close_source,
                        };
                        let msg = if effective_close {
                            "已设为转入后归档原会话"
                        } else {
                            "已设为保持原会话打开"
                        };
                        match view.card {
                            Some(c) => {
                                ChannelCardActionResult::with_card(CardToastType::Info, msg, c)
                            }
                            None => ChannelCardActionResult::toast(CardToastType::Info, msg),
                        }
                    }
                    Err(err) => ChannelCardActionResult::toast(CardToastType::Error, err.message),
                }
            }
            "promote_to_project" | "promote_to_project_form" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let source_ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let source_state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(source_ws), Some(source_state)) =
                    (ref_item, source_ws, source_state)
                else {
                    return ChannelCardActionResult::toast(
                        CardToastType::Error,
                        "找不到该通用会话",
                    );
                };
                if !self.is_general_workspace(Some(&source_ws)) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "仅支持将通用会话转入项目",
                    );
                }
                let target_project_id = if action == "promote_to_project_form" {
                    form_str("targetProjectId")
                } else {
                    str_val("targetProjectId")
                };
                if target_project_id.is_empty() {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        "请先选择要转入的目标项目",
                    );
                }
                let close_source = str_val("closeSource") != "false";
                let target_ws = self.workspace_by_id(&target_project_id);
                let Some(target_ws) = target_ws.filter(|w| !self.is_general_workspace(Some(w)))
                else {
                    let card = self
                        .build_promote_view(&ref_item, Some(close_source))
                        .await
                        .ok()
                        .and_then(|v| v.card);
                    return match card {
                        Some(c) => ChannelCardActionResult::with_card(
                            CardToastType::Error,
                            "目标项目不存在或已移除",
                            c,
                        ),
                        None => ChannelCardActionResult::toast(
                            CardToastType::Error,
                            "目标项目不存在或已移除",
                        ),
                    };
                };
                if target_ws.online == Some(false) {
                    let card = self
                        .build_promote_view(&ref_item, Some(close_source))
                        .await
                        .ok()
                        .and_then(|v| v.card);
                    let msg = Self::offline_message(&target_ws);
                    return match card {
                        Some(c) => {
                            ChannelCardActionResult::with_card(CardToastType::Warning, msg, c)
                        }
                        None => ChannelCardActionResult::toast(CardToastType::Warning, msg),
                    };
                }
                {
                    let mut st = self
                        .inner
                        .state
                        .lock()
                        .expect("controller state mutex poisoned");
                    if !st.in_flight_promotes.insert(ref_item.task_id.clone()) {
                        return ChannelCardActionResult::toast(
                            CardToastType::Info,
                            "正在转入项目中，请稍候…",
                        );
                    }
                }
                let target_label = Self::workspace_label(&target_ws);
                let submitting_card = PromoteCardPayload {
                    source_project_id: source_ws.id.clone(),
                    source_task_id: ref_item.task_id.clone(),
                    workspace_name: Self::workspace_label(&source_ws),
                    title: source_state.title.clone(),
                    index: self.task_index_of(&ref_item),
                    phase: PromoteCardPhase::Submitting,
                    close_source,
                    source_close_note: None,
                    carry_summary: None,
                    previous_promotions: None,
                    projects: Vec::new(),
                    target_project_id: Some(target_ws.id.clone()),
                    target_project_name: Some(target_label.clone()),
                    target_task_id: None,
                    target_task_title: None,
                    target_has_plan: None,
                    status_message: Some(format!(
                        "⏳ 正在转入项目 **{target_label}** 并迁移方案、讨论摘要与附件…"
                    )),
                    open_url: None,
                };
                let ctrl = self.clone();
                let card_msg_id = ctx.message_id.clone();
                let target_label_bg = target_label.clone();
                tokio::spawn(async move {
                    let result = ctrl
                        .run_promote_to_target(
                            &ref_item,
                            &source_ws,
                            &source_state,
                            &target_ws,
                            close_source,
                            false,
                        )
                        .await;
                    match result {
                        Ok((target_ref, message)) => {
                            let key = format!("promote-ok:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    message,
                                    &key,
                                    &target_ref,
                                    OutboundKind::Info,
                                )
                                .await;
                            if let Some(mid) = card_msg_id.as_deref()
                                && !ctrl.inner.stopped.load(Ordering::Acquire)
                            {
                                ctrl.inner.store.record_message(
                                    mid,
                                    MessageRef {
                                        root: target_ref.root.clone(),
                                        task_id: target_ref.task_id.clone(),
                                        node_id: target_ref
                                            .node_id
                                            .clone()
                                            .filter(|n| n != "local"),
                                        kind: OutboundKind::Info,
                                        run_id: None,
                                        elicitation_id: None,
                                    },
                                );
                                ctrl.inner.store.save();
                            }
                        }
                        Err(err) => {
                            let err_msg = err.message;
                            let open_url = ctrl.task_open_url(Some(&source_ws), &ref_item.task_id);
                            let failed_card = PromoteCardPayload {
                                source_project_id: source_ws.id.clone(),
                                source_task_id: ref_item.task_id.clone(),
                                workspace_name: Self::workspace_label(&source_ws),
                                title: source_state.title.clone(),
                                index: ctrl.task_index_of(&ref_item),
                                phase: PromoteCardPhase::Failed,
                                close_source,
                                source_close_note: None,
                                carry_summary: None,
                                previous_promotions: None,
                                projects: Vec::new(),
                                target_project_id: Some(target_ws.id.clone()),
                                target_project_name: Some(target_label_bg.clone()),
                                target_task_id: None,
                                target_task_title: None,
                                target_has_plan: None,
                                status_message: Some(format!(
                                    "❌ 转入项目「{target_label_bg}」失败：{err_msg}"
                                )),
                                open_url,
                            };
                            let key = format!("promote-fail:{}:{}", ref_item.task_id, now_millis());
                            let _ = ctrl
                                .patch_or_send(
                                    card_msg_id.as_deref(),
                                    ChannelOutboundMessage::with_card(
                                        format!(
                                            "{}\n❌ 转入项目「{target_label_bg}」失败：{err_msg}",
                                            ctrl.header(&ref_item, Some(&source_state))
                                        ),
                                        ChannelCardPayload::Promote(failed_card),
                                    ),
                                    &key,
                                    &ref_item,
                                    OutboundKind::Info,
                                )
                                .await;
                        }
                    }
                    let mut st = ctrl
                        .inner
                        .state
                        .lock()
                        .expect("controller state mutex poisoned");
                    st.in_flight_promotes.remove(&ref_item.task_id);
                });
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    format!("正在转入「{target_label}」…"),
                    ChannelCardPayload::Promote(submitting_card),
                )
            }
            "promote_cancel" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Info, "已取消转入");
                };
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    "已取消转入",
                    ChannelCardPayload::Promote(PromoteCardPayload {
                        source_project_id: ws.id.clone(),
                        source_task_id: ref_item.task_id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        title: state.title,
                        index: self.task_index_of(&ref_item),
                        phase: PromoteCardPhase::Cancelled,
                        close_source: true,
                        source_close_note: None,
                        carry_summary: None,
                        previous_promotions: None,
                        projects: Vec::new(),
                        target_project_id: None,
                        target_project_name: None,
                        target_task_id: None,
                        target_task_title: None,
                        target_has_plan: None,
                        status_message: Some("⏹ 已取消转入，通用会话保持不变。".to_string()),
                        open_url: None,
                    }),
                )
            }
            "close_task" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                let discard_worktree = str_val("discardWorktree") == "true";
                let res = match self
                    .inner
                    .backend
                    .close_task(
                        &ws,
                        &ref_item.task_id,
                        CloseTaskBackendOptions {
                            discard_worktree: Some(discard_worktree),
                        },
                    )
                    .await
                {
                    Ok(res) => res,
                    Err(err) => {
                        return ChannelCardActionResult::toast(CardToastType::Error, err.message);
                    }
                };
                if same_task_ref(
                    self.inner.store.state_snapshot().focus.as_ref(),
                    Some(&ref_item),
                ) {
                    self.focus(None, None);
                }
                if normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                    (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                        root: ref_item.root.clone(),
                        id: ref_item.task_id.clone(),
                        project_updated: false,
                    });
                }
                let summary = if res.worktree_cleaned == Some(true) {
                    "✅ 任务已关闭，并已清理 Worktree。"
                } else {
                    "✅ 任务已关闭（保留了 Worktree 中的未合并改动）。"
                };
                let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                ChannelCardActionResult::with_card(
                    CardToastType::Success,
                    "任务已关闭",
                    ChannelCardPayload::CloseConfirm(CloseConfirmCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: ref_item.task_id.clone(),
                        title: state.title,
                        index: self.task_index_of(&ref_item),
                        message: "关闭操作已完成。".to_string(),
                        resolved_summary: Some(summary.to_string()),
                        open_url,
                    }),
                )
            }
            "cancel_close" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let (Some(ref_item), Some(ws), Some(state)) = (ref_item, ws, state) else {
                    return ChannelCardActionResult::toast(CardToastType::Info, "已取消关闭");
                };
                let open_url = self.task_open_url(Some(&ws), &ref_item.task_id);
                ChannelCardActionResult::with_card(
                    CardToastType::Info,
                    "已取消关闭",
                    ChannelCardPayload::CloseConfirm(CloseConfirmCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: ref_item.task_id.clone(),
                        title: state.title,
                        index: self.task_index_of(&ref_item),
                        message: "已取消关闭，任务保持开放。".to_string(),
                        resolved_summary: Some("⏹ 已取消关闭".to_string()),
                        open_url,
                    }),
                )
            }
            "stop_task" => {
                let task_id = str_val("taskId");
                let pid = optional_project_id();
                let ref_item = self.resolve_task(&task_id, pid.as_deref()).await;
                let ws = ref_item.as_ref().and_then(|r| self.workspace_of_ref(r));
                let (Some(ref_item), Some(ws)) = (ref_item, ws) else {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                };
                if self.read_task(&ref_item).await.is_none() {
                    return ChannelCardActionResult::toast(CardToastType::Error, "找不到该任务");
                }
                let cancelled = self
                    .inner
                    .backend
                    .cancel_task_run(&ws, &ref_item.task_id)
                    .await
                    .unwrap_or(false);
                if cancelled && normalize_task_ref_node_id(ws.node_id.as_deref()) == "local" {
                    (self.inner.on_task_updated)(ChannelTaskUpdatedEvent {
                        root: ref_item.root.clone(),
                        id: ref_item.task_id.clone(),
                        project_updated: false,
                    });
                }
                let origin = str_val("origin");
                let card = if origin == "tasks" {
                    self.build_tasks_view().await.card
                } else {
                    self.build_status_view(&ref_item, None, false).await.card
                };
                let (toast_type, msg) = if cancelled {
                    (CardToastType::Success, "已请求停止运行")
                } else {
                    (CardToastType::Info, "当前没有正在运行的任务")
                };
                match card {
                    Some(c) => ChannelCardActionResult::with_card(toast_type, msg, c),
                    None => ChannelCardActionResult::toast(toast_type, msg),
                }
            }
            "answer_elicitation"
            | "accept_url_elicitation"
            | "accept_empty_elicitation"
            | "decline_elicitation"
            | "submit_elicitation_form"
            | "cancel_elicitation" => {
                let elicitation_id = str_val("elicitationId");
                let run_id = str_val("runId");
                let task_id = str_val("taskId");
                let project_id = str_val("projectId");
                let ref_item = self
                    .resolve_task(
                        &task_id,
                        (!project_id.is_empty()).then_some(project_id.as_str()),
                    )
                    .await;
                let ws = ref_item
                    .as_ref()
                    .and_then(|r| self.workspace_of_ref(r))
                    .or_else(|| {
                        if !project_id.is_empty() {
                            self.workspace_by_id(&project_id)
                        } else {
                            None
                        }
                    })
                    .unwrap_or_else(|| self.inner.general.clone());
                if ws.online == Some(false) {
                    return ChannelCardActionResult::toast(
                        CardToastType::Warning,
                        Self::offline_message(&ws),
                    );
                }
                let state = match ref_item.as_ref() {
                    Some(r) => self.read_task(r).await,
                    None => None,
                };
                let pending = self
                    .inner
                    .backend
                    .list_pending_elicitations(&ws)
                    .await
                    .unwrap_or_default();
                let item = pending
                    .into_iter()
                    .find(|i| i.elicitation_id == elicitation_id);
                let Some(item) = item else {
                    let fallback_item = PendingElicitationItem {
                        elicitation_id,
                        run_id,
                        root: ref_item
                            .as_ref()
                            .map(|r| r.root.clone())
                            .unwrap_or_else(|| ws.root.clone()),
                        project_id: Some(ws.id.clone()),
                        task_id: task_id.clone(),
                        action: AgentAction::Turn,
                        harness: String::new(),
                        tool_call_id: None,
                        server_name: None,
                        mode: None,
                        source: None,
                        message: "该提问已处理或已失效".to_string(),
                        url: None,
                        fields: Vec::new(),
                        requested_at: now_millis(),
                    };
                    return ChannelCardActionResult::with_card(
                        CardToastType::Info,
                        "该提问已处理或已失效",
                        ChannelCardPayload::Elicitation(ElicitationCardPayload {
                            project_id: ws.id.clone(),
                            workspace_name: Self::workspace_label(&ws),
                            task_id: task_id.clone(),
                            title: state.map(|s| s.title).unwrap_or(task_id),
                            index: None,
                            item: fallback_item,
                            resolved_status: Some(ElicitationResolvedStatus::Cancelled),
                            resolved_summary: Some("该提问已处理或已失效".to_string()),
                            open_url: None,
                        }),
                    );
                };

                let (response, summary, resolved_status) = match action {
                    "cancel_elicitation" => (
                        ElicitationResponsePayload {
                            action: ElicitationAction::Cancel,
                            content: None,
                        },
                        "已放弃回答".to_string(),
                        ElicitationResolvedStatus::Cancelled,
                    ),
                    "decline_elicitation" => (
                        ElicitationResponsePayload {
                            action: ElicitationAction::Decline,
                            content: None,
                        },
                        "已拒绝确认".to_string(),
                        ElicitationResolvedStatus::Cancelled,
                    ),
                    "accept_url_elicitation" => (
                        ElicitationResponsePayload {
                            action: ElicitationAction::Accept,
                            content: None,
                        },
                        "已确认授权，任务继续运行".to_string(),
                        ElicitationResolvedStatus::Accepted,
                    ),
                    "accept_empty_elicitation" => (
                        ElicitationResponsePayload {
                            action: ElicitationAction::Accept,
                            content: Some(BTreeMap::new()),
                        },
                        "已确认，任务继续运行".to_string(),
                        ElicitationResolvedStatus::Accepted,
                    ),
                    "submit_elicitation_form" => {
                        let empty_map = Map::new();
                        let form_map = ctx.form_value.as_ref().unwrap_or(&empty_map);
                        match parse_elicitation_form_values(&item.fields, form_map) {
                            Ok(resp) => {
                                let has_secret = item.fields.iter().any(|f| f.secret == Some(true));
                                let sum = if has_secret {
                                    "已提交全部回答（敏感内容已隐藏，任务继续运行）"
                                } else {
                                    "已提交全部回答（任务继续运行）"
                                };
                                (resp, sum.to_string(), ElicitationResolvedStatus::Accepted)
                            }
                            Err(err_msg) => {
                                return ChannelCardActionResult::toast(
                                    CardToastType::Warning,
                                    err_msg,
                                );
                            }
                        }
                    }
                    _ => {
                        let field_key = str_val("fieldKey");
                        let raw_value = str_val("value");
                        let value_type = str_val("valueType");
                        let label = {
                            let l = str_val("label");
                            if !l.is_empty() { l } else { raw_value.clone() }
                        };
                        if field_key.is_empty() {
                            return ChannelCardActionResult::toast(
                                CardToastType::Error,
                                "缺少字段标识",
                            );
                        }
                        let target_field = item.fields.iter().find(|f| f.key == field_key);
                        let typed_value = if value_type == "boolean" {
                            ElicitationValue::Bool(raw_value == "true")
                        } else {
                            ElicitationValue::String(raw_value)
                        };
                        let mut content = BTreeMap::new();
                        content.insert(field_key, typed_value);
                        let sum = if target_field.is_some_and(|f| f.secret == Some(true)) {
                            "已提交回答（敏感内容已隐藏，任务继续运行）".to_string()
                        } else {
                            format!("已选择：{label}（任务继续运行）")
                        };
                        (
                            ElicitationResponsePayload {
                                action: ElicitationAction::Accept,
                                content: Some(content),
                            },
                            sum,
                            ElicitationResolvedStatus::Accepted,
                        )
                    }
                };

                if let Err(err) = self
                    .inner
                    .backend
                    .resolve_elicitation(&ws, &item.run_id, &item.elicitation_id, response)
                    .await
                {
                    return ChannelCardActionResult::toast(CardToastType::Error, err.message);
                }

                let task_ref = Self::make_ref(&ws, &item.task_id);
                let latest_state = self.read_task(&task_ref).await;
                self.focus(
                    Some(&task_ref),
                    Some(latest_state.as_ref().map(|s| s.title.as_str())),
                );
                let toast_msg = if resolved_status == ElicitationResolvedStatus::Accepted {
                    "已提交回答"
                } else {
                    "已放弃回答"
                };
                ChannelCardActionResult::with_card(
                    CardToastType::Success,
                    toast_msg,
                    ChannelCardPayload::Elicitation(ElicitationCardPayload {
                        project_id: ws.id.clone(),
                        workspace_name: Self::workspace_label(&ws),
                        task_id: item.task_id.clone(),
                        title: latest_state
                            .map(|s| s.title)
                            .unwrap_or_else(|| item.task_id.clone()),
                        index: self.task_index_of(&task_ref),
                        item,
                        resolved_status: Some(resolved_status),
                        resolved_summary: Some(summary),
                        open_url: None,
                    }),
                )
            }
            _ => ChannelCardActionResult::toast(CardToastType::Warning, "不支持的卡片操作"),
        }
    }
}
