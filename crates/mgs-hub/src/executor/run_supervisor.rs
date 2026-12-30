//! Active run handle supervision, busy/phase tracking, RAII process & code-root lock
//! management, warm worker leasing, watchdog/elicitation hibernation, and orphan recovery.
//!
//! Mirrors `src/hub/executor/run_supervisor.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use mgs_core::engine::{
    EnvSanitizePurpose, FinalizeRunStartCommitOptions, HUB_INTERRUPTED_ATTENTION_REASON,
    ReusableCheckResult, RuntimeTaskSignals, SanitizeEnvOptions, TaskMutationOutput,
    UpdateTaskMetaOptions, UpdateTaskMetaPatch, apply_harness_task_title,
    build_sanitized_child_env, finalize_run_start_commit, mutate_task, read_task_state,
    resolve_base_branch_tip_async, resolve_hub_base_dir, task_plan_path, task_runs_dir,
    update_task_meta, upsert_task_run,
};
use mgs_core::fs::{
    canonical_root, is_process_alive, read_bounded_text, read_jsonl_trace_incremental,
};
use mgs_core::process_tree::configure_tokio_process_group;
use mgs_core::review_evidence::ReviewKeys;
use mgs_core::shell::{ShellResolveDeps, resolve_command_spawn};
use mgs_core::task_engine::{UpsertTaskRunOptions, build_local_no_proxy_env};
use mgs_core::task_worktree::task_comparison_base_async;
use mgs_core::validate::sanitize_harness_session_title;
use mgs_git::{
    CodeRootLockMode, CodeRootLockOwner, SnapshotOptions, acquire_code_root_lock,
    observe_git_snapshot,
};
use mgs_protocol::{
    AgentAction, AgentRunRecord, DriverCapabilities, DriverOsSandboxMode, ElicitationField,
    ElicitationSource, HarnessId, MAX_RUN_LOG_BYTES, MAX_RUN_TRACE_BYTES, MangosteenError,
    MangosteenErrorCode, MangosteenResult, ModelTarget, ProjectCheckCommand, ProviderSessionCursor,
    ResolvedMcpServer, ReviewEvidenceCoverage, RunBillingMode, RunDispatchReason,
    RunFailureCategory, RunHandoffMode, RunReviewInput, RunStatus, RunTokenUsage, RunTraceEvent,
    RunTraceEventPayload, RunWorkerMode, TaskWorktreeState, WorkspaceKind,
};
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::process::Command as TokioCommand;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::approval_policy::{ApprovalPolicyOptions, create_run_approval_policy};
use crate::codex_app_server::CodexCompactOptions;
use crate::drivers::acp_driver::{map_acp_attach_options, resolve_custom_acp_runtime_target};
use crate::drivers::codex_driver::map_codex_attach_options;
use crate::drivers::registry::RunDriverRegistry;
use crate::drivers::types::{
    CustomAcpAgentLookup, DeltaChannel, DiscoveredAcpModel, DriverApprovalRequest,
    DriverAttachOptions, DriverElicitationRequest, DriverElicitationResolveSource,
    DriverInputAttachment, DriverResolveContext, DriverRunResult, FallbackNativeSlashBuilder,
    FallbackPromptBuilder, HarnessSlashCommand as DriverSlashCommand, NativeSlashPromptPayload,
    RunDriverId, RunDriverSession, RunPermissionPolicy, WarmPoolProtocol as DriverWarmPoolProtocol,
};
use crate::elicitation_broker::{
    ElicitationBroker, ElicitationResolveSource, ElicitationRunContext, is_elicitation_hibernatable,
};
use crate::harness_cmd::{RunTimeoutOverrides, resolve_elicitation_ttl_ms, resolve_run_timeouts};
use crate::harness_slash_commands::RawHarnessSlashCommand;
use crate::media_ingest::CapturedGeneratedMedia as IngestCapturedGeneratedMedia;
use crate::pricing::ResolvedModelPriceSpec;
use crate::routing::{resolve_runtime_identity, resolve_session_runtime_bucket};
use crate::trace_collector::{
    AuthoritativeTotalsInput, ContextUsageInput, RunTraceCollector, TraceCollectorOptions,
};
use crate::types::HarnessInfo;

use super::check_reuse::{AgentVerifiedCheckTracker, ResolveBaseBranchHeadFn};
use super::review_retry::unavailable_review;
use super::review_workspace::{MaterializedReview, PreparedReview, ReviewMode, materialize_review};
use super::types::{
    ActiveRunSummary, ExecutorEventEmitter, LiveRunHandle, LiveSessionControl,
    OrphanProcessIdentityExpectation, PipelinePhaseName, PipelinePhaseState, ReviewRetryLaunch,
    acp_handle_to_driver_session, cancel_elicitation_payload, canonical_or_self,
    canonical_or_self_str, from_driver_elicitation_resolve_source, from_driver_media,
    from_driver_slash_commands, hide_tokio_command_window, is_process_group_alive,
    kill_process_group_by_pid, make_custom_acp_lookup, make_task_key, now_ms,
    read_process_identity, terminate_orphaned_process_group, to_approval_permission_policy,
    to_approval_request, to_driver_discovered_model, to_driver_harness_info,
    to_elicitation_request_input, to_trace_price_spec,
};
use super::worker_pool::{
    AcquireWorkerRequest, ProtocolWorkerPool, ProtocolWorkerPoolOptions,
    WarmWorkerConnectionHandle, WarmWorkerProtocol, WarmWorkerScope, WorkerLeaseKeyComponents,
    WorkerPoolStats, compute_env_signature, compute_worker_lease_key,
    resolve_acp_profile_for_harness,
};

const REVIEW_ENV_ALLOWLIST: &[&str] = &[
    "HOME",
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "CODEX_HOME",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
];

const REVIEW_ENV_WIN32_ALLOWLIST: &[&str] = &[
    "SystemRoot",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ComSpec",
];

pub fn build_review_spawn_env(
    host_env: Option<&BTreeMap<String, String>>,
    driver_env: Option<&BTreeMap<String, String>>,
    platform: Option<&str>,
) -> BTreeMap<String, String> {
    let owned_host: BTreeMap<String, String>;
    let source = match host_env {
        Some(h) => h,
        None => {
            owned_host = std::env::vars().collect();
            &owned_host
        }
    };
    let is_win32 = match platform {
        Some(p) => p == "win32",
        None => cfg!(windows),
    };
    let mut base = BTreeMap::new();
    for key in REVIEW_ENV_ALLOWLIST {
        if let Some(val) = source.get(*key) {
            base.insert((*key).to_string(), val.clone());
        }
    }
    if is_win32 {
        for key in REVIEW_ENV_WIN32_ALLOWLIST {
            if let Some(val) = source.get(*key) {
                base.insert((*key).to_string(), val.clone());
            }
        }
    }
    base.entry("LANG".to_string())
        .or_insert_with(|| "C.UTF-8".to_string());

    let mut overrides: BTreeMap<String, Option<String>> = build_local_no_proxy_env(Some(source))
        .into_iter()
        .map(|(k, v)| (k, Some(v)))
        .collect();
    if let Some(denv) = driver_env {
        for (k, v) in denv {
            overrides.insert(k.clone(), Some(v.clone()));
        }
    }

    build_sanitized_child_env(&SanitizeEnvOptions {
        purpose: EnvSanitizePurpose::Agent,
        harness: None,
        base_env: Some(base),
        overrides: Some(overrides),
        platform: platform.map(ToString::to_string),
    })
}

pub type OnAvailableCommandsCallback =
    Arc<dyn Fn(HarnessId, Vec<RawHarnessSlashCommand>, Option<&str>) + Send + Sync>;
pub type OnDiscoveredModelsCallback = Arc<dyn Fn(&str, Vec<DiscoveredAcpModel>) + Send + Sync>;

pub struct RunSupervisorDeps {
    pub driver_registry: RunDriverRegistry,
    pub elicitation_broker: ElicitationBroker,
    pub emit: ExecutorEventEmitter,
    pub on_available_commands: Option<OnAvailableCommandsCallback>,
    pub on_discovered_models: Option<OnDiscoveredModelsCallback>,
    pub worker_pool_options: Option<ProtocolWorkerPoolOptions>,
    pub custom_acp_lookup: Option<CustomAcpAgentLookup>,
}

pub struct ExecutionKeyInput<'a> {
    pub root: &'a Path,
    pub task_id: &'a str,
    pub code_root: &'a Path,
    pub extra_dirs: &'a [String],
    pub mcp_signature: &'a str,
    pub target: &'a ModelTarget,
    pub target_harness_info: Option<&'a HarnessInfo>,
    pub action: AgentAction,
    pub workspace_kind: Option<WorkspaceKind>,
}

#[derive(Debug, Clone, Default)]
pub struct CancelTaskRunOptions {
    pub skip_post_run_worktree: bool,
    pub wait_for_settle_ms: Option<u64>,
    pub exact: bool,
    pub include_auxiliary: bool,
    pub ignore_exclusive: bool,
}

#[derive(Debug, Clone)]
pub struct CompactCodexThreadOptions {
    pub root: PathBuf,
    pub task_id: String,
    pub thread_id: String,
    pub cwd: Option<String>,
    pub reuse_key: String,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct CompactCodexThreadResult {
    pub ok: bool,
    pub reason: Option<String>,
}

pub type CheckTargetFn = Arc<dyn Fn() -> MangosteenResult<()> + Send + Sync>;

pub struct LaunchRunInput {
    pub check_target: CheckTargetFn,
    pub reuse_key: Option<String>,
    pub warm_switch_from_reuse_key: Option<String>,
    pub warm_switch_resume: bool,
    pub review: Option<PreparedReview>,
    pub retry: Option<ReviewRetryLaunch>,
    pub base: PathBuf,
    pub task_id: String,
    pub code_root: PathBuf,
    pub workspace_kind: Option<WorkspaceKind>,
    pub run_id: String,
    pub action: AgentAction,
    pub dispatch_reason: RunDispatchReason,
    pub consultation_question: Option<String>,
    pub target: ModelTarget,
    pub target_harness_info: Option<HarnessInfo>,
    pub harnesses: Vec<HarnessInfo>,
    pub prompt: String,
    pub developer_instructions: Option<String>,
    pub prompt_without_role_prefix: Option<String>,
    pub fallback_fresh_prompt: Option<FallbackPromptBuilder>,
    pub native_slash_prompt: Option<NativeSlashPromptPayload>,
    pub fallback_native_slash_prompt: Option<FallbackNativeSlashBuilder>,
    pub input_attachments: Vec<DriverInputAttachment>,
    pub fallback_input_attachments: Vec<DriverInputAttachment>,
    pub extra_dirs: Vec<String>,
    pub mcp_servers: Vec<ResolvedMcpServer>,
    pub mcp_signature: Option<String>,
    pub mcp_skipped_warnings: Vec<String>,
    pub can_resume: bool,
    pub existing_cursor: Option<ProviderSessionCursor>,
    pub handoff_mode: RunHandoffMode,
    pub parent_run_id: Option<String>,
    pub summary_signal: Option<CancellationToken>,
    pub consume_queued_turn_id: Option<String>,
    pub trace_path: PathBuf,
    pub started_at: i64,
    pub quota_pool: String,
    pub billing_mode: RunBillingMode,
    pub model_spec: ResolvedModelPriceSpec,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub worktree_base_branch: Option<String>,
    pub worktree_base_ref: Option<String>,
    pub worktree_base_head: Option<String>,
    pub tracked_check_commands: Vec<ProjectCheckCommand>,
    pub collect_session_title: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchdogTimeoutReason {
    Idle,
    MaxDuration,
    ElicitationTtl,
}

#[derive(Debug, Clone, Default)]
pub struct TimeoutDetail {
    pub timed_out: bool,
    pub reason: Option<WatchdogTimeoutReason>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct HibernationState {
    pub hibernated: bool,
    pub questions: Vec<ElicitationField>,
    pub clean: bool,
}

#[derive(Debug, Clone, Default)]
pub struct RuntimeOutputsSnapshot {
    pub captured_session_id: Option<String>,
    pub reply_parts: Vec<String>,
    pub captured_media: Vec<IngestCapturedGeneratedMedia>,
    pub structured_questions: Vec<ElicitationField>,
    pub authoritative_usage: Option<RunTokenUsage>,
    pub authoritative_turns_count: Option<u64>,
    pub spawn_error_msg: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ReviewLaunchMeta {
    pub mode: ReviewMode,
    pub keys: ReviewKeys,
    pub snapshot_coverage: Option<ReviewEvidenceCoverage>,
}

pub struct LaunchedRunContext {
    pub review_copy: Option<MaterializedReview>,
    pub review_meta: Option<ReviewLaunchMeta>,
    pub run_id: String,
    pub handle: Arc<Mutex<LiveRunHandle>>,
    pub session_control: LiveSessionControl,
    session_done: Mutex<Option<Pin<Box<dyn Future<Output = DriverRunResult> + Send>>>>,
    pub driver_id: RunDriverId,
    pub initial_run_record: AgentRunRecord,
    pub dispatch_seq: u64,
    pub worker_mode: RunWorkerMode,
    pub trace_collector: Arc<Mutex<RunTraceCollector>>,
    pub watchdog_handle: JoinHandle<()>,
    protocol_setup_ms: Arc<Mutex<Option<u64>>>,
    timeout_state: Arc<Mutex<TimeoutDetail>>,
    hibernation_state: Arc<Mutex<HibernationState>>,
    runtime_outputs: Arc<Mutex<RuntimeOutputsSnapshot>>,
    summary_signal: Option<CancellationToken>,
    check_reuse_tracker: Option<AgentVerifiedCheckTracker>,
    commit_start_params: (PathBuf, String, String, FinalizeRunStartCommitOptions),
}

impl LaunchedRunContext {
    pub fn take_session_done(
        &self,
    ) -> Option<Pin<Box<dyn Future<Output = DriverRunResult> + Send>>> {
        self.session_done
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    pub fn get_protocol_setup_ms(&self) -> Option<u64> {
        *self
            .protocol_setup_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_timed_out(&self) -> bool {
        let state_timed_out = self
            .timeout_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .timed_out;
        state_timed_out
            || self
                .summary_signal
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
    }

    pub fn get_timeout_detail(&self) -> TimeoutDetail {
        let mut detail = self
            .timeout_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if self
            .summary_signal
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            detail.timed_out = true;
        }
        detail
    }

    pub fn get_hibernation_state(&self) -> HibernationState {
        self.hibernation_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn read_runtime_outputs(&self) -> RuntimeOutputsSnapshot {
        self.runtime_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub async fn resolve_reusable_checks(
        &self,
        final_code_tree_hash: Option<&str>,
    ) -> HashMap<String, ReusableCheckResult> {
        match &self.check_reuse_tracker {
            Some(tracker) => {
                tracker
                    .resolve_reusable_for_hash(final_code_tree_hash)
                    .await
            }
            None => HashMap::new(),
        }
    }

    pub fn take_commit_start_metadata(&self) -> impl Future<Output = ()> + Send + 'static {
        let (base, task_id, run_id, opts) = self.commit_start_params.clone();
        async move {
            if opts.child_pid.is_some()
                || opts.child_identity.is_some()
                || opts.consume_queued_turn_id.is_some()
            {
                let _ = finalize_run_start_commit(&base, &task_id, &run_id, opts).await;
            }
        }
    }
}

struct SupervisorState {
    runs: HashMap<String, Arc<Mutex<LiveRunHandle>>>,
    active_run_by_task: HashMap<String, String>,
    active_oracle_by_task: HashMap<String, String>,
    pending_run_starts: HashSet<String>,
    exclusive_ops: HashSet<String>,
    draining_tasks: HashSet<String>,
    pipeline_busy_tasks: HashMap<String, HashSet<String>>,
    pipeline_phases: HashMap<String, PipelinePhaseState>,
    pipeline_abort_tokens: HashMap<String, Arc<CancellationToken>>,
    worker_by_run_id: HashMap<String, String>,
}

struct SupervisorInner {
    hub_boot_id: String,
    driver_registry: RunDriverRegistry,
    elicitation_broker: ElicitationBroker,
    emit: ExecutorEventEmitter,
    on_available_commands: Option<OnAvailableCommandsCallback>,
    on_discovered_models: Option<OnDiscoveredModelsCallback>,
    custom_acp_lookup: CustomAcpAgentLookup,
    worker_pool: ProtocolWorkerPool,
    state: Mutex<SupervisorState>,
    idle_notify: Notify,
}

#[derive(Clone)]
pub struct RunSupervisor {
    inner: Arc<SupervisorInner>,
}

impl RunSupervisor {
    pub fn new(deps: RunSupervisorDeps) -> Self {
        let hub_boot_id = format!("boot-{}", hex::encode(rand::random::<[u8; 6]>()));
        let worker_pool = ProtocolWorkerPool::new(deps.worker_pool_options.unwrap_or_default());
        let custom_acp_lookup = deps
            .custom_acp_lookup
            .unwrap_or_else(make_custom_acp_lookup);
        Self {
            inner: Arc::new(SupervisorInner {
                hub_boot_id,
                driver_registry: deps.driver_registry,
                elicitation_broker: deps.elicitation_broker,
                emit: deps.emit,
                on_available_commands: deps.on_available_commands,
                on_discovered_models: deps.on_discovered_models,
                custom_acp_lookup,
                worker_pool,
                state: Mutex::new(SupervisorState {
                    runs: HashMap::new(),
                    active_run_by_task: HashMap::new(),
                    active_oracle_by_task: HashMap::new(),
                    pending_run_starts: HashSet::new(),
                    exclusive_ops: HashSet::new(),
                    draining_tasks: HashSet::new(),
                    pipeline_busy_tasks: HashMap::new(),
                    pipeline_phases: HashMap::new(),
                    pipeline_abort_tokens: HashMap::new(),
                    worker_by_run_id: HashMap::new(),
                }),
                idle_notify: Notify::new(),
            }),
        }
    }

    pub fn hub_boot_id(&self) -> &str {
        &self.inner.hub_boot_id
    }

    pub fn driver_registry(&self) -> &RunDriverRegistry {
        &self.inner.driver_registry
    }

    pub fn custom_acp_lookup(&self) -> CustomAcpAgentLookup {
        Arc::clone(&self.inner.custom_acp_lookup)
    }

    pub fn release_worker_for_run(&self, run_id: &str, healthy: bool, reason: Option<&str>) {
        let worker_id = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.worker_by_run_id.remove(run_id)
        };
        if let Some(wid) = worker_id {
            self.inner.worker_pool.release(&wid, healthy, reason);
        }
    }

    pub fn evict_task_workers(&self, root: &Path, task_id: &str, reason: Option<&str>) -> usize {
        self.inner.worker_pool.evict_task(root, task_id, reason)
    }

    pub fn evict_project_workers(&self, root: &Path, reason: Option<&str>) -> usize {
        self.inner.worker_pool.evict_project(root, reason)
    }

    pub fn evict_runtime_workers(&self, runtime_identity: &str, reason: Option<&str>) -> usize {
        self.inner
            .worker_pool
            .evict_runtime(runtime_identity, reason)
    }

    pub fn evict_all_workers(&self, reason: Option<&str>) -> usize {
        self.inner.worker_pool.evict_all(reason)
    }

    pub fn get_worker_pool_stats(&self) -> WorkerPoolStats {
        self.inner.worker_pool.snapshot_stats()
    }

    /// One deterministic proof for native cursors, warm workers, and compaction.
    pub fn execution_key(&self, input: &ExecutionKeyInput<'_>) -> Option<String> {
        let resolve_ctx = DriverResolveContext {
            target: input.target.clone(),
            action: input.action,
            target_harness_info: input.target_harness_info.map(to_driver_harness_info),
            resumed_session_id: None,
            extra_dirs: input.extra_dirs.to_vec(),
            custom_acp_lookup: Some(Arc::clone(&self.inner.custom_acp_lookup)),
        };
        let driver = self.inner.driver_registry.driver_for(&resolve_ctx)?;
        let caps = driver.capabilities(&resolve_ctx);
        let readonly = matches!(
            input.action,
            AgentAction::Review | AgentAction::Ask | AgentAction::Summarize
        );
        if !readonly && !caps.native_resume {
            return None;
        }

        let mut dirs: Vec<PathBuf> = vec![input.root.to_path_buf(), input.code_root.to_path_buf()];
        for extra in input.extra_dirs {
            dirs.push(PathBuf::from(extra));
        }
        let mut mounts = Vec::with_capacity(dirs.len());
        for dir in &dirs {
            let meta = fs::metadata(dir).ok()?;
            if !meta.is_dir() {
                return None;
            }
            let real = canonical_root(dir).ok()?;
            let birth_ns = meta
                .created()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            #[cfg(unix)]
            let (dev, ino) = {
                use std::os::unix::fs::MetadataExt;
                (meta.dev(), meta.ino())
            };
            #[cfg(not(unix))]
            let (dev, ino) = (0u64, 0u64);
            mounts.push(format!("{}:{dev}:{ino}:{birth_ns}", real.to_string_lossy()));
        }

        let spawn = if driver.warm_pool_protocol().is_some() {
            Some(driver.resolve_spawn(&resolve_ctx).ok()?)
        } else {
            None
        };

        let overrides = spawn.as_ref().and_then(|s| {
            s.env.as_ref().map(|e| {
                e.iter()
                    .map(|(k, v)| (k.clone(), Some(v.clone())))
                    .collect::<BTreeMap<_, _>>()
            })
        });
        let env = build_sanitized_child_env(&SanitizeEnvOptions {
            purpose: EnvSanitizePurpose::Agent,
            harness: Some(input.target.harness),
            base_env: None,
            overrides,
            platform: None,
        });
        let policy = if readonly {
            "readonly"
        } else if input.action == AgentAction::Plan {
            "plan"
        } else {
            "write"
        };
        let os_sandbox_str = match caps.os_sandbox {
            Some(DriverOsSandboxMode::Native) => "native",
            Some(DriverOsSandboxMode::HubWrapped) => "hub_wrapped",
            Some(DriverOsSandboxMode::None) | None => "none",
        };
        let workspace_kind_str = match input.workspace_kind.unwrap_or(WorkspaceKind::Project) {
            WorkspaceKind::Project => "project",
            WorkspaceKind::General => "general",
        };
        let mut args = vec![
            driver.id().as_str().to_string(),
            policy.to_string(),
            os_sandbox_str.to_string(),
            workspace_kind_str.to_string(),
            serde_json::to_string(&mounts).unwrap_or_default(),
        ];
        if let Some(ref sp) = spawn {
            args.extend(sp.args.iter().cloned());
        }

        let command = spawn
            .as_ref()
            .map(|s| s.command.as_str())
            .or_else(|| {
                input
                    .target_harness_info
                    .and_then(|info| info.executable.as_deref())
            })
            .unwrap_or_else(|| driver.id().as_str());

        let runtime_bucket =
            resolve_session_runtime_bucket(input.target.harness.as_str(), &input.target.model);
        let env_sig = compute_env_signature(&env);

        Some(compute_worker_lease_key(&WorkerLeaseKeyComponents {
            harness: input.target.harness,
            runtime_identity: Some(&runtime_bucket),
            scope: if readonly {
                WarmWorkerScope::Readonly
            } else {
                WarmWorkerScope::Lead
            },
            root: input.root,
            task_id: input.task_id,
            code_root: input.code_root,
            command,
            args: &args,
            env_signature: &env_sig,
            mcp_signature: Some(input.mcp_signature),
            reuse_key: None,
        }))
    }

    pub fn resolve_warm_plan_switch_reuse_key(
        &self,
        input: &ExecutionKeyInput<'_>,
    ) -> Option<String> {
        if input.action != AgentAction::Plan {
            return None;
        }
        let resolve_ctx = DriverResolveContext {
            target: input.target.clone(),
            action: input.action,
            target_harness_info: input.target_harness_info.map(to_driver_harness_info),
            resumed_session_id: None,
            extra_dirs: input.extra_dirs.to_vec(),
            custom_acp_lookup: Some(Arc::clone(&self.inner.custom_acp_lookup)),
        };
        let driver = self.inner.driver_registry.driver_for(&resolve_ctx)?;
        if driver.warm_pool_protocol() != Some(DriverWarmPoolProtocol::Acp) {
            return None;
        }
        let write_input = ExecutionKeyInput {
            action: AgentAction::Turn,
            ..*input
        };
        let write_key = self.execution_key(&write_input)?;
        self.inner
            .worker_pool
            .can_switch_to_plan(&write_key)
            .then_some(write_key)
    }

    pub async fn compact_codex_thread(
        &self,
        opts: CompactCodexThreadOptions,
    ) -> CompactCodexThreadResult {
        let base = match canonical_root(&opts.root) {
            Ok(b) => b,
            Err(e) => {
                return CompactCodexThreadResult {
                    ok: false,
                    reason: Some(e.message),
                };
            }
        };
        let timeout_ms = opts.timeout_ms.unwrap_or(90_000);
        let Some(worker) = self.inner.worker_pool.lease_idle_codex_worker(
            &base,
            &opts.task_id,
            &opts.reuse_key,
            &opts.thread_id,
        ) else {
            return CompactCodexThreadResult {
                ok: false,
                reason: Some("no_compatible_worker".to_string()),
            };
        };

        let mut healthy = false;
        let result = match &worker.connection {
            WarmWorkerConnectionHandle::Codex(conn) => {
                let res = conn
                    .compact_thread(
                        &opts.thread_id,
                        Some(CodexCompactOptions {
                            cwd: opts.cwd,
                            timeout_ms: Some(timeout_ms),
                        }),
                    )
                    .await;
                healthy = res.ok && conn.is_reusable();
                CompactCodexThreadResult {
                    ok: res.ok,
                    reason: res.error,
                }
            }
            WarmWorkerConnectionHandle::Acp(_) => CompactCodexThreadResult {
                ok: false,
                reason: Some("no_compatible_worker".to_string()),
            },
        };
        self.inner.worker_pool.release(
            &worker.id,
            healthy,
            Some(if healthy {
                "native_compact_ok"
            } else {
                "native_compact_failed"
            }),
        );
        result
    }

    pub fn add_pending_start(&self, task_key: &str) {
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.pending_run_starts.insert(task_key.to_string());
    }

    pub fn remove_pending_start(&self, task_key: &str) {
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.pending_run_starts.remove(task_key);
        drop(st);
        self.inner.idle_notify.notify_waiters();
    }

    pub fn is_exclusive_op_active(&self, root: &Path, task_id: &str) -> bool {
        let key = make_task_key(root, task_id);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.exclusive_ops.contains(&key)
    }

    pub fn is_draining(&self, root: &Path, task_id: &str) -> bool {
        let key = make_task_key(root, task_id);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.draining_tasks.contains(&key)
    }

    pub async fn with_exclusive_task_lock<T, F, Fut>(
        &self,
        root: &Path,
        task_id: &str,
        busy_message: &str,
        f: F,
    ) -> MangosteenResult<T>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = MangosteenResult<T>>,
    {
        let key = make_task_key(root, task_id);
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if Self::is_task_key_busy_locked(&st, &key, false, false) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::AlreadyRunning,
                    busy_message,
                ));
            }
            st.exclusive_ops.insert(key.clone());
        }
        let res = f().await;
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.exclusive_ops.remove(&key);
        }
        self.inner.idle_notify.notify_waiters();
        res
    }

    pub async fn with_task_drain_lock<T, F, Fut>(
        &self,
        root: &Path,
        task_id: &str,
        skip_post_run_worktree: bool,
        wait_for_settle_ms: Option<u64>,
        f: F,
    ) -> MangosteenResult<T>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = MangosteenResult<T>>,
    {
        let base = canonical_root(root)?;
        let key = make_task_key(&base, task_id);
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.draining_tasks.contains(&key) || st.exclusive_ops.contains(&key) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "任务正在执行清理、关闭或回退操作，请稍后再试",
                ));
            }
            st.draining_tasks.insert(key.clone());
            st.exclusive_ops.insert(key.clone());
        }

        let res = async {
            self.cancel_task_run(
                &base,
                task_id,
                None,
                CancelTaskRunOptions {
                    include_auxiliary: true,
                    skip_post_run_worktree,
                    wait_for_settle_ms: Some(wait_for_settle_ms.unwrap_or(5_000)),
                    exact: false,
                    ignore_exclusive: true,
                },
            )
            .await?;

            if self.is_task_busy(&base, task_id, true) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "等待当前运行结束后再清理任务",
                ));
            }
            if let Ok(state) = read_task_state(&base, task_id)
                && state.messages.iter().any(|m| {
                    m.delegation
                        .as_ref()
                        .is_some_and(|d| d.status == RunStatus::Running)
                })
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "任务仍有未落盘结束的运行记录，请稍后重试",
                ));
            }
            f().await
        }
        .await;

        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.draining_tasks.remove(&key);
            st.exclusive_ops.remove(&key);
        }
        self.inner.idle_notify.notify_waiters();
        res
    }

    pub fn add_pipeline_busy(&self, task_key: &str, run_id: &str) {
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.pipeline_busy_tasks
            .entry(task_key.to_string())
            .or_default()
            .insert(run_id.to_string());
    }

    pub fn remove_pipeline_busy(&self, task_key: &str, run_id: &str) {
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(set) = st.pipeline_busy_tasks.get_mut(task_key) {
                set.remove(run_id);
                if set.is_empty() {
                    st.pipeline_busy_tasks.remove(task_key);
                }
            }
        }
        self.inner.idle_notify.notify_waiters();
    }

    pub fn set_pipeline_phase(
        &self,
        root: &Path,
        task_id: &str,
        source_run_id: &str,
        phase: PipelinePhaseName,
        check_name: Option<&str>,
    ) {
        let base_str = canonical_or_self_str(root);
        let key = format!("{base_str}::{task_id}");
        let started_at = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let started_at = match st.pipeline_phases.get(&key) {
                Some(prev) if prev.source_run_id == source_run_id && prev.phase == phase => {
                    prev.started_at
                }
                _ => now_ms(),
            };
            st.pipeline_phases.insert(
                key,
                PipelinePhaseState {
                    source_run_id: source_run_id.to_string(),
                    phase,
                    started_at,
                    check_name: check_name.map(ToString::to_string),
                },
            );
            started_at
        };
        let mut ev = json!({
            "type": "pipeline.phase",
            "root": base_str,
            "taskId": task_id,
            "sourceRunId": source_run_id,
            "phase": phase,
            "startedAt": started_at,
        });
        if let Some(name) = check_name
            && let Some(obj) = ev.as_object_mut()
        {
            obj.insert("checkName".into(), json!(name));
        }
        (self.inner.emit)(ev);
    }

    pub fn clear_pipeline_phase(&self, root: &Path, task_id: &str, source_run_id: &str) {
        let base_str = canonical_or_self_str(root);
        let key = format!("{base_str}::{task_id}");
        let removed = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st
                .pipeline_phases
                .get(&key)
                .is_some_and(|p| p.source_run_id == source_run_id)
            {
                st.pipeline_phases.remove(&key);
                true
            } else {
                false
            }
        };
        if removed {
            (self.inner.emit)(json!({
                "type": "pipeline.phase",
                "root": base_str,
                "taskId": task_id,
                "sourceRunId": source_run_id,
                "phase": null,
            }));
        }
    }

    pub fn get_pipeline_phase(&self, root: &Path, task_id: &str) -> Option<PipelinePhaseState> {
        let key = make_task_key(root, task_id);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.pipeline_phases.get(&key).cloned()
    }

    pub fn set_waiting_elicitation_count(&self, run_id: &str, count: usize) {
        let handle = {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.runs.get(run_id).cloned()
        };
        if let Some(h) = handle
            && let Ok(mut guard) = h.lock()
        {
            guard.waiting_elicitation_count = count;
        }
    }

    pub fn get_active_handle(
        &self,
        root: &Path,
        task_id: &str,
    ) -> Option<Arc<Mutex<LiveRunHandle>>> {
        let key = make_task_key(root, task_id);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let rid = st.active_run_by_task.get(&key)?;
        st.runs.get(rid).cloned()
    }

    pub fn get_active_oracle_handle(
        &self,
        root: &Path,
        task_id: &str,
    ) -> Option<Arc<Mutex<LiveRunHandle>>> {
        let key = make_task_key(root, task_id);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let rid = st.active_oracle_by_task.get(&key)?;
        st.runs.get(rid).cloned()
    }

    pub fn has_active_oracle(&self, root: &Path, task_id: &str) -> bool {
        let key = make_task_key(root, task_id);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.active_oracle_by_task.contains_key(&key)
    }

    pub fn get_run_handle(&self, run_id: &str) -> Option<Arc<Mutex<LiveRunHandle>>> {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.runs.get(run_id).cloned()
    }

    pub fn get_live_run_count(&self) -> usize {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .runs
            .len()
    }

    pub fn clear_active_task_run(&self, task_key: &str, run_id: &str) {
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_run_by_task.get(task_key).map(String::as_str) == Some(run_id) {
            st.active_run_by_task.remove(task_key);
        }
        if st.active_oracle_by_task.get(task_key).map(String::as_str) == Some(run_id) {
            st.active_oracle_by_task.remove(task_key);
        }
    }

    pub fn evict_run(&self, run_id: &str, task_key: Option<&str>) {
        let removed_key = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let derived_key = task_key.map(ToString::to_string).or_else(|| {
                st.runs
                    .get(run_id)
                    .and_then(|h| h.lock().ok().map(|g| format!("{}::{}", g.root, g.task_id)))
            });
            if let Some(ref key) = derived_key {
                if st.active_run_by_task.get(key).map(String::as_str) == Some(run_id) {
                    st.active_run_by_task.remove(key);
                }
                if st.active_oracle_by_task.get(key).map(String::as_str) == Some(run_id) {
                    st.active_oracle_by_task.remove(key);
                }
            }
            st.runs.remove(run_id);
            derived_key
        };
        if removed_key.is_some() {
            self.inner.idle_notify.notify_waiters();
        }
    }

    fn is_task_key_busy_locked(
        st: &SupervisorState,
        key: &str,
        lead_only: bool,
        ignore_exclusive: bool,
    ) -> bool {
        if !lead_only && st.active_oracle_by_task.contains_key(key) {
            return true;
        }
        if let Some(active_id) = st.active_run_by_task.get(key)
            && let Some(handle) = st.runs.get(active_id)
            && handle
                .lock()
                .ok()
                .is_some_and(|g| g.status == RunStatus::Running)
        {
            return true;
        }
        if st.pipeline_busy_tasks.contains_key(key) || st.pending_run_starts.contains(key) {
            return true;
        }
        if !ignore_exclusive && (st.exclusive_ops.contains(key) || st.draining_tasks.contains(key))
        {
            return true;
        }
        false
    }

    pub fn is_task_busy(&self, root: &Path, task_id: &str, ignore_exclusive: bool) -> bool {
        let key = make_task_key(root, task_id);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        Self::is_task_key_busy_locked(&st, &key, false, ignore_exclusive)
    }

    pub fn is_lead_busy(&self, root: &Path, task_id: &str) -> bool {
        let key = make_task_key(root, task_id);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        Self::is_task_key_busy_locked(&st, &key, true, false)
    }

    pub async fn wait_for_task_settled(
        &self,
        root: &Path,
        task_id: &str,
        timeout_ms: u64,
        ignore_exclusive: bool,
    ) -> bool {
        let key = make_task_key(root, task_id);
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms.max(50));
        loop {
            let notified = self.inner.idle_notify.notified();
            {
                let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if !Self::is_task_key_busy_locked(&st, &key, false, ignore_exclusive) {
                    return true;
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                return !Self::is_task_key_busy_locked(&st, &key, false, ignore_exclusive);
            }
        }
    }

    pub fn get_active_task_ids_for_root(&self, root: &Path) -> HashSet<String> {
        let base_str = canonical_or_self_str(root);
        let prefix = format!("{base_str}::");
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut ids = HashSet::new();
        for handle in st.runs.values() {
            if let Ok(g) = handle.lock()
                && g.status == RunStatus::Running
                && g.root == base_str
            {
                ids.insert(g.task_id.clone());
            }
        }
        for key in st
            .pipeline_busy_tasks
            .keys()
            .chain(st.pending_run_starts.iter())
            .chain(st.exclusive_ops.iter())
        {
            if let Some(tid) = key.strip_prefix(&prefix) {
                ids.insert(tid.to_string());
            }
        }
        ids
    }

    pub fn get_runtime_signals_for_root(&self, root: &Path) -> HashMap<String, RuntimeTaskSignals> {
        let base_str = canonical_or_self_str(root);
        let prefix = format!("{base_str}::");
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = HashMap::new();
        for handle in st.runs.values() {
            if let Ok(g) = handle.lock() {
                if g.root != base_str || g.status != RunStatus::Running {
                    continue;
                }
                if g.action == AgentAction::Ask {
                    continue;
                }
                map.insert(
                    g.task_id.clone(),
                    RuntimeTaskSignals {
                        is_running: true,
                        waiting_elicitation_count: g.waiting_elicitation_count as u64,
                    },
                );
            }
        }
        for key in st
            .pipeline_busy_tasks
            .keys()
            .chain(st.pending_run_starts.iter())
            .chain(st.exclusive_ops.iter())
        {
            if let Some(tid) = key.strip_prefix(&prefix) {
                map.entry(tid.to_string()).or_insert(RuntimeTaskSignals {
                    is_running: true,
                    waiting_elicitation_count: 0,
                });
            }
        }
        map
    }

    pub fn list_active_runs(&self, root: Option<&Path>) -> Vec<ActiveRunSummary> {
        let base_filter = root.map(canonical_or_self_str);
        let now = now_ms();
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        for handle in st.runs.values() {
            if let Ok(g) = handle.lock() {
                if let Some(ref want) = base_filter
                    && &g.root != want
                {
                    continue;
                }
                if g.status != RunStatus::Running {
                    continue;
                }
                out.push(ActiveRunSummary {
                    id: g.run_id.clone(),
                    task_id: g.task_id.clone(),
                    root: g.root.clone(),
                    action: g.action,
                    harness: g.harness.as_str().to_string(),
                    model: g.model.clone(),
                    effective_model: g.effective_model.clone(),
                    model_fallback: g.model_fallback,
                    reasoning_effort: g.reasoning_effort.clone(),
                    status: g.status,
                    started_at: g.started_at,
                    ended_at: g.ended_at,
                    exit_code: g.exit_code,
                    duration_ms: (now - g.started_at).max(0) as u64,
                    consultation_question: g.consultation_question.clone(),
                    capabilities: g.capabilities.clone(),
                    waiting_elicitation_count: g.waiting_elicitation_count,
                });
            }
        }
        out
    }

    pub fn read_run_log(&self, root: &Path, task_id: &str, run_id: &str) -> String {
        let base = canonical_or_self(root);
        let base_str = base.to_string_lossy().to_string();
        if let Some(handle) = self.get_run_handle(run_id)
            && let Ok(g) = handle.lock()
            && g.root == base_str
            && g.task_id == task_id
        {
            return g.raw_log.clone();
        }
        let Ok(runs_dir) = task_runs_dir(&base, task_id) else {
            return String::new();
        };
        let log_path = runs_dir.join(format!("{run_id}.log"));
        if !log_path.exists() {
            return String::new();
        }
        read_bounded_text(&log_path, MAX_RUN_LOG_BYTES).unwrap_or_default()
    }

    pub fn read_run_trace(
        &self,
        root: &Path,
        task_id: &str,
        run_id: &str,
    ) -> (Vec<RunTraceEvent>, bool) {
        let base = canonical_or_self(root);
        let base_str = base.to_string_lossy().to_string();
        if let Some(handle) = self.get_run_handle(run_id)
            && let Ok(g) = handle.lock()
            && g.root == base_str
            && g.task_id == task_id
        {
            let events = if let Some(ref tc) = g.trace_collector {
                tc.lock()
                    .map(|c| c.get_recent_memory_events(2000))
                    .unwrap_or_default()
            } else {
                g.trace_events.clone()
            };
            let has = !events.is_empty();
            return (events, has);
        }
        let Ok(runs_dir) = task_runs_dir(&base, task_id) else {
            return (Vec::new(), false);
        };
        let trace_path = runs_dir.join(format!("{run_id}.events.jsonl"));
        if !trace_path.exists() {
            return (Vec::new(), false);
        }
        match read_jsonl_trace_incremental(&trace_path, MAX_RUN_TRACE_BYTES + 64 * 1024, 0, 2000) {
            Ok(page) => {
                let events: Vec<RunTraceEvent> = page
                    .events
                    .into_iter()
                    .filter_map(|v| serde_json::from_value(v).ok())
                    .collect();
                let has = !events.is_empty();
                (events, has)
            }
            Err(_) => (Vec::new(), false),
        }
    }

    pub fn begin_pipeline_cancellation_scope(&self, task_key: &str) -> Arc<CancellationToken> {
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = st.pipeline_abort_tokens.get(task_key)
            && !existing.is_cancelled()
        {
            return Arc::clone(existing);
        }
        let token = Arc::new(CancellationToken::new());
        st.pipeline_abort_tokens
            .insert(task_key.to_string(), Arc::clone(&token));
        token
    }

    pub fn end_pipeline_cancellation_scope(&self, task_key: &str, token: &Arc<CancellationToken>) {
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let same = st
            .pipeline_abort_tokens
            .get(task_key)
            .is_some_and(|existing| Arc::ptr_eq(existing, token));
        if same {
            st.pipeline_abort_tokens.remove(task_key);
        }
    }

    pub async fn cancel_task_run(
        &self,
        root: &Path,
        task_id: &str,
        run_id: Option<&str>,
        opts: CancelTaskRunOptions,
    ) -> MangosteenResult<bool> {
        let base = canonical_root(root)?;
        let base_str = base.to_string_lossy().to_string();
        let key = format!("{base_str}::{task_id}");

        let (active_ids_to_cancel, pipeline_token_to_abort) = {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rid) = run_id {
                let is_active = st.active_run_by_task.get(&key).map(String::as_str) == Some(rid)
                    || st.active_oracle_by_task.get(&key).map(String::as_str) == Some(rid);
                let is_task_handle = st.runs.get(rid).is_some_and(|h| {
                    h.lock()
                        .ok()
                        .is_some_and(|g| g.root == base_str && g.task_id == task_id)
                });
                let is_pipeline_busy = st
                    .pipeline_busy_tasks
                    .get(&key)
                    .is_some_and(|set| set.contains(rid));
                if !is_active && !is_task_handle && !is_pipeline_busy {
                    return Ok(false);
                }
            }

            if opts.exact {
                let target_handle = match run_id {
                    Some(rid)
                        if st.active_oracle_by_task.get(&key).map(String::as_str) == Some(rid) =>
                    {
                        st.runs.get(rid)
                    }
                    _ => st
                        .active_run_by_task
                        .get(&key)
                        .and_then(|rid| st.runs.get(rid)),
                };
                let valid = target_handle.is_some_and(|h| {
                    h.lock().ok().is_some_and(|g| {
                        run_id.is_some_and(|rid| g.run_id == rid)
                            && g.root == base_str
                            && g.task_id == task_id
                            && g.status == RunStatus::Running
                            && !g.cancelled
                    })
                });
                if !valid {
                    return Ok(false);
                }
            }

            if opts.skip_post_run_worktree {
                for h in st.runs.values() {
                    if let Ok(mut g) = h.lock()
                        && g.root == base_str
                        && g.task_id == task_id
                    {
                        g.skip_post_run_worktree = true;
                    }
                }
            }

            let mut ids = Vec::new();
            if let Some(rid) = run_id {
                ids.push(rid.to_string());
            } else {
                let lead_id = st.active_run_by_task.get(&key).cloned();
                if let Some(ref lid) = lead_id {
                    ids.push(lid.clone());
                }
                if let Some(oid) = st.active_oracle_by_task.get(&key)
                    && (opts.include_auxiliary
                        || opts.wait_for_settle_ms.is_some_and(|ms| ms > 0)
                        || lead_id.is_none())
                {
                    ids.push(oid.clone());
                }
            }

            let token = if opts.exact {
                None
            } else {
                st.pipeline_abort_tokens.get(&key).cloned()
            };
            (ids, token)
        };

        let mut cancelled_any = false;
        if let Some(token) = pipeline_token_to_abort
            && !token.is_cancelled()
        {
            token.cancel();
            cancelled_any = true;
        }

        for active_id in active_ids_to_cancel {
            let (handle_opt, is_pipeline_busy, has_worker) = {
                let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                (
                    st.runs.get(&active_id).cloned(),
                    st.pipeline_busy_tasks
                        .get(&key)
                        .is_some_and(|set| set.contains(&active_id)),
                    st.worker_by_run_id.contains_key(&active_id),
                )
            };
            if let Some(handle) = handle_opt {
                let (was_running, session_opt, child_pid, marked_pipeline_cancel) = {
                    let mut g = handle.lock().unwrap_or_else(|e| e.into_inner());
                    if g.status == RunStatus::Running {
                        g.cancelled = true;
                        if opts.skip_post_run_worktree {
                            g.skip_post_run_worktree = true;
                        }
                        (true, g.session.clone(), g.child_pid, false)
                    } else if is_pipeline_busy && !g.cancelled {
                        g.cancelled = true;
                        if opts.skip_post_run_worktree {
                            g.skip_post_run_worktree = true;
                        }
                        (false, None, None, true)
                    } else {
                        (false, None, None, false)
                    }
                };
                if was_running {
                    self.inner.elicitation_broker.clear_run(&active_id);
                    if let Some(sess) = session_opt {
                        sess.cancel();
                    }
                    if has_worker {
                        self.release_worker_for_run(&active_id, false, Some("cancelled"));
                    } else {
                        kill_process_group_by_pid(child_pid);
                    }
                    cancelled_any = true;
                } else if marked_pipeline_cancel {
                    cancelled_any = true;
                }
            }
        }

        if let Some(wait_ms) = opts.wait_for_settle_ms
            && wait_ms > 0
        {
            let settled = self
                .wait_for_task_settled(&base, task_id, wait_ms, opts.ignore_exclusive)
                .await;
            if !settled {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "等待当前运行结束后再清理任务",
                ));
            }
        }

        Ok(cancelled_any)
    }

    pub fn abort_running_handle(&self, run_id: &str) {
        let (handle_opt, has_worker) = {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            (
                st.runs.get(run_id).cloned(),
                st.worker_by_run_id.contains_key(run_id),
            )
        };
        if let Some(handle) = handle_opt
            && let Ok(g) = handle.lock()
            && g.status == RunStatus::Running
        {
            let child_pid = g.child_pid;
            drop(g);
            if has_worker {
                self.release_worker_for_run(run_id, false, Some("aborted"));
            } else {
                kill_process_group_by_pid(child_pid);
            }
        }
    }

    pub fn force_cleanup_partial_run(&self, run_id: &str, task_key: &str) {
        let (handle_opt, has_worker) = {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            (
                st.runs.get(run_id).cloned(),
                st.worker_by_run_id.contains_key(run_id),
            )
        };
        if let Some(handle) = handle_opt {
            let child_pid = {
                let mut g = handle.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(mut lease) = g.lock_lease.take() {
                    lease.release();
                }
                g.child_pid
            };
            if has_worker {
                self.release_worker_for_run(run_id, false, Some("partial_cleanup"));
            } else {
                kill_process_group_by_pid(child_pid);
            }
            self.inner.elicitation_broker.clear_run(run_id);
        }
        self.evict_run(run_id, Some(task_key));
    }

    pub async fn recover_orphaned_runs(&self, roots: &[PathBuf]) {
        self.inner.worker_pool.recover_orphaned_workers();
        for root in roots {
            let Ok(base) = canonical_root(root) else {
                continue;
            };
            let tasks_dir = base.join(".mangosteen").join("tasks");
            let Ok(entries) = fs::read_dir(&tasks_dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if !entry.file_type().is_ok_and(|t| t.is_dir()) || !name.starts_with("task-") {
                    continue;
                }
                let Ok(state) = read_task_state(&base, &name) else {
                    continue;
                };
                if state.messages.iter().any(|m| {
                    m.delegation
                        .as_ref()
                        .is_some_and(|d| d.status == RunStatus::Running)
                }) {
                    let _ = mutate_task(&base, &state.id, None, |mut cur, now| async move {
                        for m in &mut cur.messages {
                            if let Some(ref mut d) = m.delegation
                                && d.status == RunStatus::Running
                            {
                                m.at = now;
                                m.text = "历史委派已中断".to_string();
                                d.status = RunStatus::Failed;
                                d.needs_verification = Some(true);
                            }
                        }
                        Ok(TaskMutationOutput::state_only(cur))
                    })
                    .await;
                }
                let mut recovered_any = false;
                for run in &state.runs {
                    let hub_dead = run.hub_pid.is_none_or(|p| !is_process_alive(p));
                    if run.status == RunStatus::Running && hub_dead {
                        if let Some(child_pid) = run.child_pid
                            && (is_process_alive(child_pid) || is_process_group_alive(child_pid))
                        {
                            let expect = OrphanProcessIdentityExpectation {
                                identity: run.child_identity.clone(),
                                env_marker: Some(("MANGOSTEEN_RUN_ID".to_string(), run.id.clone())),
                            };
                            terminate_orphaned_process_group(child_pid, Some(&expect));
                        }
                        let mut failed_run = run.clone();
                        failed_run.status = RunStatus::Failed;
                        failed_run.failure_category = Some(RunFailureCategory::HubInterrupted);
                        failed_run.ended_at = Some(now_ms());
                        failed_run.error_summary =
                            Some("Hub 重启后检测到中断的孤儿运行".to_string());
                        let _ = upsert_task_run(
                            &base,
                            &state.id,
                            failed_run,
                            UpsertTaskRunOptions::default(),
                        )
                        .await;
                        recovered_any = true;
                    }
                }
                if recovered_any && state.attention_reason.is_none() {
                    let _ = update_task_meta(
                        &base,
                        &state.id,
                        UpdateTaskMetaPatch {
                            attention_reason: Some(Some(
                                HUB_INTERRUPTED_ATTENTION_REASON.to_string(),
                            )),
                            ..Default::default()
                        },
                        UpdateTaskMetaOptions::default(),
                    )
                    .await;
                }
            }
        }
    }

    pub fn shutdown_all(&self) {
        let (abort_tokens, live_handles, phase_keys) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let abort_tokens: Vec<_> = st
                .pipeline_abort_tokens
                .drain()
                .map(|(_, tok)| tok)
                .collect();
            let live_handles: Vec<_> = st
                .runs
                .iter()
                .map(|(rid, h)| {
                    (
                        rid.clone(),
                        Arc::clone(h),
                        st.worker_by_run_id.contains_key(rid),
                    )
                })
                .collect();
            let phase_keys: Vec<_> = st
                .pipeline_phases
                .iter()
                .map(|(k, p)| (k.clone(), p.source_run_id.clone()))
                .collect();
            (abort_tokens, live_handles, phase_keys)
        };

        for tok in abort_tokens {
            if !tok.is_cancelled() {
                tok.cancel();
            }
        }
        for (run_id, handle, has_worker) in live_handles {
            let (was_running, session_opt, child_pid) = {
                let mut g = handle.lock().unwrap_or_else(|e| e.into_inner());
                if g.status == RunStatus::Running {
                    g.cancelled = true;
                    (true, g.session.clone(), g.child_pid)
                } else {
                    (false, None, None)
                }
            };
            if was_running {
                self.inner.elicitation_broker.clear_run(&run_id);
                if let Some(sess) = session_opt {
                    sess.cancel();
                }
                if has_worker {
                    self.release_worker_for_run(&run_id, false, Some("shutdown"));
                } else {
                    kill_process_group_by_pid(child_pid);
                }
            }
        }
        self.inner.worker_pool.shutdown_all();
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.worker_by_run_id.clear();
        }
        for (key, source_run_id) in phase_keys {
            if let Some(sep) = key.rfind("::") {
                self.clear_pipeline_phase(Path::new(&key[..sep]), &key[sep + 2..], &source_run_id);
            }
        }
    }

    pub async fn wait_for_worker_shutdown(&self, timeout_ms: u64) {
        self.inner.worker_pool.wait_for_disposed(timeout_ms).await;
    }

    /// Resolves driver/sandbox BEFORE acquiring the code-root lock, and guarantees
    /// full rollback of lock, child process, maps, and elicitation state if ANY step throws.
    pub async fn launch_run(&self, input: LaunchRunInput) -> MangosteenResult<LaunchedRunContext> {
        let is_review = input.action == AgentAction::Review;
        let is_ask = input.action == AgentAction::Ask;
        let is_summarize = input.action == AgentAction::Summarize;
        let is_read_only_action = is_review || is_ask || is_summarize;
        let is_plan = input.action == AgentAction::Plan;
        let permission_policy = if is_read_only_action {
            RunPermissionPolicy::ActiveReview
        } else if is_plan {
            RunPermissionPolicy::Plan
        } else {
            RunPermissionPolicy::Write
        };
        let lock_mode = if is_read_only_action || is_plan {
            CodeRootLockMode::Read
        } else {
            CodeRootLockMode::Write
        };

        // Phase 1: pure driver resolution BEFORE taking any lock.
        let resolve_ctx = DriverResolveContext {
            target: input.target.clone(),
            action: input.action,
            target_harness_info: input
                .target_harness_info
                .as_ref()
                .map(to_driver_harness_info),
            resumed_session_id: if input.can_resume {
                input.existing_cursor.as_ref().map(|c| c.session_id.clone())
            } else {
                None
            },
            extra_dirs: input.extra_dirs.clone(),
            custom_acp_lookup: Some(Arc::clone(&self.inner.custom_acp_lookup)),
        };
        let driver_plan = self.inner.driver_registry.resolve(&resolve_ctx)?;
        let driver = driver_plan.driver;
        let is_general = input.workspace_kind == Some(WorkspaceKind::General);
        let native_read_only = (is_read_only_action || is_plan)
            && driver_plan.capabilities.os_sandbox == Some(DriverOsSandboxMode::Native);

        if input
            .summary_signal
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "运行超时",
            ));
        }

        if is_review
            && (input.review.is_none()
                || input.can_resume
                || input.reuse_key.is_some()
                || !input.extra_dirs.is_empty()
                || !input.mcp_servers.is_empty()
                || !input.input_attachments.is_empty()
                || !input.fallback_input_attachments.is_empty())
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Forbidden,
                "审查必须使用独立的固定输入",
            ));
        }
        if let Some(ref retry) = input.retry
            && (!is_review
                || input.review.is_none()
                || input.can_resume
                || (retry.input.native_read_only && !native_read_only))
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Forbidden,
                "目标模型无法保持原审查的只读隔离，请选择同等隔离的模型",
            ));
        }

        let base_spawn_env = if is_review || is_ask {
            build_review_spawn_env(None, driver_plan.spawn.env.as_ref(), None)
        } else {
            let mut overrides: BTreeMap<String, Option<String>> = BTreeMap::new();
            if let Some(ref denv) = driver_plan.spawn.env {
                for (k, v) in denv {
                    overrides.insert(k.clone(), Some(v.clone()));
                }
            }
            for (k, v) in build_local_no_proxy_env(None) {
                overrides.insert(k, Some(v));
            }
            if is_general {
                overrides.insert(
                    "GIT_CEILING_DIRECTORIES".to_string(),
                    Some(resolve_hub_base_dir().to_string_lossy().to_string()),
                );
            }
            overrides.insert(
                "MANGOSTEEN_TASK_ID".to_string(),
                Some(input.task_id.clone()),
            );
            overrides.insert(
                "MANGOSTEEN_ROOT".to_string(),
                Some(input.base.to_string_lossy().to_string()),
            );
            build_sanitized_child_env(&SanitizeEnvOptions {
                purpose: EnvSanitizePurpose::Agent,
                harness: Some(input.target.harness),
                base_env: None,
                overrides: Some(overrides),
                platform: None,
            })
        };

        let spawn_spec = driver_plan.spawn;
        let os_sandbox_active = native_read_only;
        let capabilities = DriverCapabilities {
            os_sandbox: Some(if native_read_only {
                DriverOsSandboxMode::Native
            } else {
                DriverOsSandboxMode::None
            }),
            ..driver_plan.capabilities
        };

        // Phase 2: acquire code-root lock and execute all stateful startup inside RAII rollback.
        let task_key = make_task_key(&input.base, &input.task_id);
        if is_ask && self.has_active_oracle(&input.base, &input.task_id) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::AlreadyRunning,
                "当前任务已有进行中的会诊，请等待完成或先停止",
            ));
        }

        let action_label = match input.action {
            AgentAction::Turn => "turn",
            AgentAction::Plan => "plan",
            AgentAction::Heal => "heal",
            AgentAction::Review => "review",
            AgentAction::Ask => "ask",
            AgentAction::Summarize => "summarize",
        };
        let lock_lease = match acquire_code_root_lock(
            &input.code_root,
            lock_mode,
            CodeRootLockOwner {
                kind: format!("run:{action_label}"),
                task_id: Some(input.task_id.clone()),
                run_id: Some(input.run_id.clone()),
            },
            None,
        ) {
            Ok(lease) => lease,
            Err(err) => {
                if is_ask
                    && matches!(
                        err.code,
                        MangosteenErrorCode::AlreadyRunning | MangosteenErrorCode::RevisionConflict
                    )
                {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::AlreadyRunning,
                        "主程正在修改工作区，请待本轮结束后再会诊",
                    ));
                }
                return Err(err);
            }
        };

        let mut initial_run_record = AgentRunRecord {
            review_input: input.review.as_ref().map(|rev| RunReviewInput {
                native_read_only,
                ..rev.input.clone()
            }),
            review_retry: input.retry.as_ref().map(|r| r.receipt.clone()),
            id: input.run_id.clone(),
            task_id: input.task_id.clone(),
            action: input.action,
            harness: input.target.harness.as_str().to_string(),
            model: input.target.model.clone(),
            effective_model: None,
            model_fallback: None,
            reasoning_effort: input
                .target
                .reasoning_effort
                .map(|e| format!("{e:?}").to_ascii_lowercase()),
            native_session_id: None,
            hub_pid: Some(std::process::id()),
            child_pid: None,
            child_identity: None,
            status: RunStatus::Running,
            started_at: input.started_at,
            ended_at: None,
            exit_code: None,
            duration_ms: 0,
            rate_limited: None,
            handshake_failed: None,
            failure_category: None,
            error_summary: None,
            log_path: format!("runs/{}.log", input.run_id),
            quota_pool: Some(input.quota_pool.clone()),
            billing_mode: Some(input.billing_mode),
            dispatch_reason: Some(input.dispatch_reason),
            handoff_mode: Some(input.handoff_mode),
            parent_run_id: input.parent_run_id.clone(),
            usage: None,
            usage_source: None,
            cost: None,
            turns_count: None,
            tool_calls_count: None,
            tool_error_count: None,
            compaction_count: None,
            peak_context_tokens: None,
            context_window: None,
            llm_duration_ms: None,
            tool_duration_ms: None,
            ttft_ms: None,
            code_changed: None,
            wip_commit_hash: None,
            trace_path: Some(format!("runs/{}.events.jsonl", input.run_id)),
            context_path: Some(format!("runs/{}.context.json", input.run_id)),
            trace_truncated: None,
            rewound: None,
            health_warnings: None,
        };

        let mut lock_lease_opt = Some(lock_lease);
        let mut review_copy: Option<MaterializedReview> = None;
        let mut run_persisted = false;
        let mut marked_failed_on_abort = false;
        let mut spawned_child_pid: Option<u32> = None;

        let launch_res: MangosteenResult<LaunchedRunContext> = async {
            if let Some(ref rev) = input.review {
                if rev.mode == ReviewMode::Pinned {
                    review_copy =
                        Some(materialize_review(&input.code_root, &input.task_id, rev).await?);
                }
                let tip = resolve_base_branch_tip_async(
                    &input.base,
                    input.worktree_base_branch.as_deref(),
                    input.worktree_base_ref.as_deref(),
                )
                .await;
                if tip.as_deref() != Some(rev.input.base_branch_head.as_str()) {
                    return unavailable_review();
                }
                if rev.mode == ReviewMode::Direct && input.retry.is_some() {
                    let wt_state = TaskWorktreeState {
                        enabled: input.worktree_path.is_some(),
                        branch_mode: None,
                        branch_owned: None,
                        path: input.worktree_path.clone(),
                        branch: input.worktree_branch.clone(),
                        base_branch: input.worktree_base_branch.clone(),
                        base_ref: input.worktree_base_ref.clone(),
                        base_head: input.worktree_base_head.clone(),
                        setup_status: None,
                        setup_error: None,
                        copied_files: None,
                        recycled_at: None,
                    };
                    let (current_snap, current_base) = tokio::join!(
                        observe_git_snapshot(
                            &input.code_root,
                            SnapshotOptions {
                                bypass_coalesce: true,
                            },
                        ),
                        task_comparison_base_async(&input.code_root, &wt_state),
                    );
                    let snap_fp = current_snap.ok().flatten().map(|s| s.fingerprint);
                    let cmp_base = current_base.or(tip);
                    if snap_fp.as_deref() != Some(rev.input.code_tree_hash.as_str())
                        || cmp_base.as_deref() != Some(rev.input.baseline_head.as_str())
                    {
                        return unavailable_review();
                    }
                }
            }

            let cwd = review_copy
                .as_ref()
                .map(|c| c.cwd.clone())
                .unwrap_or_else(|| input.code_root.clone());

            (input.check_target)()?;

            let persisted_task = upsert_task_run(
                &input.base,
                &input.task_id,
                initial_run_record.clone(),
                UpsertTaskRunOptions {
                    consume_queued_turn_id: None,
                    allocate_dispatch_seq: !is_summarize && !is_ask,
                    expected_revision: input.retry.as_ref().map(|r| r.revision),
                },
            )
            .await?;
            let dispatch_seq = if is_summarize || is_ask {
                0
            } else {
                persisted_task.next_dispatch_seq.unwrap_or(1)
            };
            run_persisted = true;

            if input
                .summary_signal
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
            {
                marked_failed_on_abort = true;
                let mut aborted_record = initial_run_record.clone();
                aborted_record.status = RunStatus::Failed;
                aborted_record.ended_at = Some(now_ms());
                aborted_record.error_summary = Some("运行超时".to_string());
                let _ = upsert_task_run(
                    &input.base,
                    &input.task_id,
                    aborted_record,
                    UpsertTaskRunOptions::default(),
                )
                .await;
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "运行超时",
                ));
            }

            let handle_arc = Arc::new(Mutex::new(LiveRunHandle {
                run_id: input.run_id.clone(),
                task_id: input.task_id.clone(),
                root: input.base.to_string_lossy().to_string(),
                code_root: input.code_root.to_string_lossy().to_string(),
                action: input.action,
                harness: input.target.harness,
                model: input.target.model.clone(),
                effective_model: None,
                model_fallback: None,
                reasoning_effort: initial_run_record.reasoning_effort.clone(),
                status: RunStatus::Running,
                started_at: input.started_at,
                ended_at: None,
                exit_code: None,
                duration_ms: 0,
                consultation_question: input.consultation_question.clone(),
                capabilities: Some(capabilities.clone()),
                child_pid: None,
                session: None,
                lock_lease: lock_lease_opt.take(),
                raw_log: format!("$ {}\n", spawn_spec.display_command),
                trace_events: Vec::new(),
                trace_collector: None,
                cancelled: false,
                skip_post_run_worktree: false,
                waiting_elicitation_count: 0,
            }));

            {
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.runs.insert(input.run_id.clone(), Arc::clone(&handle_arc));
                if is_ask {
                    st.active_oracle_by_task
                        .insert(task_key.clone(), input.run_id.clone());
                } else {
                    st.active_run_by_task
                        .insert(task_key.clone(), input.run_id.clone());
                }
            }

            // Acquire warm worker or cold-spawn detached child process.
            let runtime_identity =
                resolve_runtime_identity(input.target.harness.as_str(), &input.target.model);
            let custom_acp_runtime = if driver.warm_pool_protocol()
                == Some(DriverWarmPoolProtocol::Acp)
                && input.target.harness == HarnessId::Acp
            {
                resolve_custom_acp_runtime_target(
                    &input.target.model,
                    Some(&self.inner.custom_acp_lookup),
                )
                .ok()
            } else {
                None
            };
            let acp_profile = if driver.warm_pool_protocol() == Some(DriverWarmPoolProtocol::Acp) {
                if let Some(ref custom) = custom_acp_runtime {
                    if custom.agent.warm_pool == Some(false) {
                        None
                    } else {
                        Some(custom.profile.clone())
                    }
                } else {
                    resolve_acp_profile_for_harness(input.target.harness)
                }
            } else {
                None
            };
            let is_codex_app_server =
                driver.warm_pool_protocol() == Some(DriverWarmPoolProtocol::Codex);
            let worker_scope = if is_read_only_action {
                WarmWorkerScope::Readonly
            } else {
                WarmWorkerScope::Lead
            };
            let use_warm_pool = input.reuse_key.is_some()
                && spawn_spec.stdio_pipe
                && self
                    .inner
                    .worker_pool
                    .is_harness_enabled(input.target.harness)
                && (acp_profile.is_some() || is_codex_app_server);

            (input.check_target)()?;

            let (worker_mode, leased_worker, mut ephemeral_child) =
                if use_warm_pool && is_codex_app_server {
                    let res = self.inner.worker_pool.acquire(AcquireWorkerRequest {
                        protocol: WarmWorkerProtocol::Codex,
                        profile: None,
                        transition_from_reuse_key: None,
                        harness: input.target.harness,
                        runtime_identity: Some(runtime_identity.clone()),
                        scope: worker_scope,
                        root: input.base.clone(),
                        task_id: input.task_id.clone(),
                        code_root: input.code_root.clone(),
                        command: spawn_spec.command.clone(),
                        args: spawn_spec.args.clone(),
                        env: base_spawn_env.clone(),
                        mcp_signature: input.mcp_signature.clone(),
                        reuse_key: input.reuse_key.clone(),
                    })?;
                    let mode = res.worker_mode;
                    (mode, Some(res.worker), None)
                } else if use_warm_pool && let Some(profile) = acp_profile {
                    let res = self.inner.worker_pool.acquire(AcquireWorkerRequest {
                        protocol: WarmWorkerProtocol::Acp,
                        profile: Some(profile),
                        transition_from_reuse_key: input.warm_switch_from_reuse_key.clone(),
                        harness: input.target.harness,
                        runtime_identity: Some(runtime_identity.clone()),
                        scope: worker_scope,
                        root: input.base.clone(),
                        task_id: input.task_id.clone(),
                        code_root: input.code_root.clone(),
                        command: spawn_spec.command.clone(),
                        args: spawn_spec.args.clone(),
                        env: base_spawn_env.clone(),
                        mcp_signature: input.mcp_signature.clone(),
                        reuse_key: input.reuse_key.clone(),
                    })?;
                    let mode = res.worker_mode;
                    (mode, Some(res.worker), None)
                } else {
                    let mut env_with_run = base_spawn_env.clone();
                    env_with_run.insert("MANGOSTEEN_RUN_ID".to_string(), input.run_id.clone());
                    let resolved_spawn = resolve_command_spawn(
                        &spawn_spec.command,
                        &spawn_spec.args,
                        &ShellResolveDeps::default(),
                    )?;
                    let mut cmd = TokioCommand::new(&resolved_spawn.command);
                    cmd.args(&resolved_spawn.args)
                        .current_dir(&cwd)
                        .stdin(if spawn_spec.stdio_pipe {
                            Stdio::piped()
                        } else {
                            Stdio::null()
                        })
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .env_clear()
                        .envs(&env_with_run);
                    configure_tokio_process_group(&mut cmd);
                    hide_tokio_command_window(&mut cmd);
                    let child = cmd.spawn().map_err(|err| {
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("启动运行进程失败（{}）：{err}", resolved_spawn.command),
                        )
                    })?;
                    (RunWorkerMode::Ephemeral, None, Some(child))
                };

            let child_pid = if let Some(ref w) = leased_worker {
                w.pid
            } else {
                ephemeral_child.as_ref().and_then(|c| c.id())
            };
            spawned_child_pid = child_pid;

            if let Some(pid) = child_pid.filter(|&p| p > 0) {
                initial_run_record.child_pid = Some(pid);
                initial_run_record.child_identity = read_process_identity(pid);
                if let Ok(mut g) = handle_arc.lock() {
                    g.child_pid = Some(pid);
                }
            }

            if let Some(ref w) = leased_worker {
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.worker_by_run_id
                    .insert(input.run_id.clone(), w.id.clone());
            }

            let check_reuse_tracker = if !is_general
                && matches!(input.action, AgentAction::Turn | AgentAction::Heal)
                && !input.tracked_check_commands.is_empty()
            {
                let base_head_resolver: Option<ResolveBaseBranchHeadFn> =
                    input.worktree_base_branch.as_ref().map(|_| {
                        let base_clone = input.base.clone();
                        let base_branch_clone = input.worktree_base_branch.clone();
                        let base_ref_clone = input.worktree_base_ref.clone();
                        Arc::new(move || {
                            let b = base_clone.clone();
                            let bb = base_branch_clone.clone();
                            let br = base_ref_clone.clone();
                            Box::pin(async move {
                                resolve_base_branch_tip_async(
                                    &b,
                                    bb.as_deref(),
                                    br.as_deref(),
                                )
                                .await
                            })
                                as Pin<Box<dyn Future<Output = Option<String>> + Send>>
                        }) as ResolveBaseBranchHeadFn
                    });
                Some(AgentVerifiedCheckTracker::new(
                    input.code_root.clone(),
                    input.tracked_check_commands.clone(),
                    None,
                    None,
                    base_head_resolver,
                ))
            } else {
                None
            };

            let emit_for_trace = Arc::clone(&self.inner.emit);
            let root_str_trace = input.base.to_string_lossy().to_string();
            let task_id_trace = input.task_id.clone();
            let run_id_trace = input.run_id.clone();
            let tracker_for_trace = check_reuse_tracker.clone();

            let trace_collector = Arc::new(Mutex::new(RunTraceCollector::new(
                TraceCollectorOptions {
                    run_id: input.run_id.clone(),
                    action: Some(input.action),
                    workspace_kind: input.workspace_kind,
                    trace_file_path: input.trace_path.clone(),
                    started_at: input.started_at,
                    billing_mode: input.billing_mode,
                    quota_pool: input.quota_pool.clone(),
                    model_spec: to_trace_price_spec(&input.model_spec),
                    on_tool_lifecycle: tracker_for_trace.map(|tracker| {
                        Arc::new(move |ev: &RunTraceEventPayload| {
                            tracker.observe_event(ev);
                        }) as crate::trace_collector::ToolLifecycleCallback
                    }),
                    on_event: Some(Arc::new(move |ev: &RunTraceEvent| {
                        emit_for_trace(json!({
                            "type": "run.trace",
                            "root": root_str_trace,
                            "taskId": task_id_trace,
                            "runId": run_id_trace,
                            "event": ev,
                        }));
                    })),
                },
            )));
            if let Ok(mut g) = handle_arc.lock() {
                g.trace_collector = Some(Arc::clone(&trace_collector));
            }

            {
                let mut run_json =
                    serde_json::to_value(&initial_run_record).unwrap_or_else(|_| json!({}));
                if let Some(obj) = run_json.as_object_mut() {
                    if let Some(ref q) = input.consultation_question {
                        obj.insert("consultationQuestion".into(), json!(q));
                    }
                    obj.insert("capabilities".into(), json!(capabilities));
                }
                let mut ev = json!({
                    "type": "run.started",
                    "root": input.base.to_string_lossy(),
                    "taskId": input.task_id,
                    "run": run_json,
                });
                if let Some(ref qid) = input.consume_queued_turn_id
                    && let Some(obj) = ev.as_object_mut()
                {
                    obj.insert("queuedTurnId".into(), json!(qid));
                }
                (self.inner.emit)(ev);
            }

            if matches!(
                worker_mode,
                RunWorkerMode::ColdSpawn | RunWorkerMode::Ephemeral
            ) {
                (self.inner.emit)(json!({
                    "type": "run.phase",
                    "root": input.base.to_string_lossy(),
                    "taskId": input.task_id,
                    "runId": input.run_id,
                    "phase": "spawning",
                    "workerMode": worker_mode,
                }));
            }

            let downgraded_warm_switch =
                input.warm_switch_resume && worker_mode != RunWorkerMode::WarmReuse;
            let effective_can_resume = input.can_resume && !downgraded_warm_switch;
            let effective_handoff_mode = if downgraded_warm_switch {
                RunHandoffMode::FreshHandoff
            } else {
                input.handoff_mode
            };
            let effective_prompt = if downgraded_warm_switch
                && let Some(ref fallback) = input.fallback_fresh_prompt
            {
                fallback()
            } else {
                input.prompt.clone()
            };
            let effective_native_slash = if downgraded_warm_switch
                && let Some(ref fallback) = input.fallback_native_slash_prompt
            {
                Some(fallback())
            } else {
                input.native_slash_prompt.clone()
            };
            let effective_input_attachments = if downgraded_warm_switch
                && !input.fallback_input_attachments.is_empty()
            {
                input.fallback_input_attachments.clone()
            } else {
                input.input_attachments.clone()
            };

            if let Ok(mut tc) = trace_collector.lock() {
                tc.append(RunTraceEventPayload::RunInit {
                    action: input.action,
                    harness: input.target.harness.as_str().to_string(),
                    model: input.target.model.clone(),
                    effective_model: None,
                    model_fallback: None,
                    reasoning_effort: initial_run_record.reasoning_effort.clone(),
                    quota_pool: input.quota_pool.clone(),
                    billing_mode: input.billing_mode,
                    dispatch_reason: input.dispatch_reason,
                    handoff_mode: effective_handoff_mode,
                    worker_mode: Some(worker_mode),
                    protocol_setup_ms: None,
                    parent_run_id: input.parent_run_id.clone(),
                    resumed_session_id: if effective_can_resume {
                        input.existing_cursor.as_ref().map(|c| c.session_id.clone())
                    } else {
                        None
                    },
                    structured_json: true,
                });
            }

            let last_activity_at = Arc::new(AtomicI64::new(now_ms()));
            let protocol_setup_ms: Arc<Mutex<Option<u64>>> = Arc::new(Mutex::new(None));
            let runtime_outputs = Arc::new(Mutex::new(RuntimeOutputsSnapshot {
                captured_session_id: if effective_can_resume {
                    input.existing_cursor.as_ref().map(|c| c.session_id.clone())
                } else {
                    None
                },
                ..Default::default()
            }));

            self.inner
                .elicitation_broker
                .register_run(ElicitationRunContext {
                    run_id: input.run_id.clone(),
                    root: input.base.to_string_lossy().to_string(),
                    task_id: input.task_id.clone(),
                    action: input.action,
                    harness: input.target.harness.as_str().to_string(),
                });

            let append_log: Arc<dyn Fn(&str) + Send + Sync> = {
                let handle_log = Arc::clone(&handle_arc);
                let emit_log = Arc::clone(&self.inner.emit);
                let root_log = input.base.to_string_lossy().to_string();
                let task_log = input.task_id.clone();
                let run_log = input.run_id.clone();
                Arc::new(move |chunk: &str| {
                    if chunk.is_empty() {
                        return;
                    }
                    if let Ok(mut g) = handle_log.lock()
                        && g.raw_log.len() < MAX_RUN_LOG_BYTES
                    {
                        g.raw_log.push_str(chunk);
                    }
                    emit_log(json!({
                        "type": "run.log",
                        "root": root_log,
                        "taskId": task_log,
                        "runId": run_log,
                        "chunk": chunk,
                    }));
                })
            };

            for warn in &input.mcp_skipped_warnings {
                append_log(&format!("[mangosteen] ⚠️ {warn}\n"));
            }

            // For ephemeral non-protocol runs, drain stderr into raw_log if the driver doesn't need it,
            // wait: protocol drivers (Codex/ACP) take `child.stderr` themselves inside `driver.attach`,
            // so we MUST NOT steal `ephemeral_child.stderr` before `driver.attach`!
            // Drivers invoke `on_display_text` for stderr output.

            let target_model_info = input.target_harness_info.as_ref().and_then(|h| {
                h.models
                    .iter()
                    .find(|m| m.id == input.target.model)
                    .or_else(|| {
                        h.models.iter().find(|m| {
                            m.effort_variants
                                .as_ref()
                                .is_some_and(|v| v.values().any(|id| id == &input.target.model))
                        })
                    })
                    .map(to_driver_discovered_model)
            });

            let on_activity = {
                let last_act = Arc::clone(&last_activity_at);
                Arc::new(move || {
                    last_act.store(now_ms(), Ordering::Relaxed);
                })
            };
            let on_phase = {
                let last_act = Arc::clone(&last_activity_at);
                let emit_phase = Arc::clone(&self.inner.emit);
                let root_p = input.base.to_string_lossy().to_string();
                let task_p = input.task_id.clone();
                let run_p = input.run_id.clone();
                Arc::new(move |phase: crate::drivers::types::RunExecutionPhase| {
                    last_act.store(now_ms(), Ordering::Relaxed);
                    emit_phase(json!({
                        "type": "run.phase",
                        "root": root_p,
                        "taskId": task_p,
                        "runId": run_p,
                        "phase": phase,
                        "workerMode": worker_mode,
                    }));
                })
            };
            let on_protocol_setup_ms = {
                let slot = Arc::clone(&protocol_setup_ms);
                Arc::new(move |ms: u64| {
                    if let Ok(mut g) = slot.lock() {
                        *g = Some(ms);
                    }
                })
            };
            let on_session_id = {
                let outs = Arc::clone(&runtime_outputs);
                Arc::new(move |sid: &str| {
                    if !sid.is_empty()
                        && let Ok(mut g) = outs.lock()
                    {
                        g.captured_session_id = Some(sid.to_string());
                    }
                })
            };
            let on_session_title = if input.collect_session_title {
                let applied = Arc::new(AtomicBool::new(false));
                let in_flight = Arc::new(AtomicBool::new(false));
                let base_title = input.base.clone();
                let task_title = input.task_id.clone();
                let emit_title = Arc::clone(&self.inner.emit);
                Some(Arc::new(move |raw_title: &str| {
                    if applied.load(Ordering::Acquire)
                        || in_flight.swap(true, Ordering::AcqRel)
                    {
                        return;
                    }
                    let Some(clean) = sanitize_harness_session_title(raw_title) else {
                        in_flight.store(false, Ordering::Release);
                        return;
                    };
                    let applied_c = Arc::clone(&applied);
                    let in_flight_c = Arc::clone(&in_flight);
                    let base_c = base_title.clone();
                    let task_c = task_title.clone();
                    let emit_c = Arc::clone(&emit_title);
                    if let Ok(rt) = tokio::runtime::Handle::try_current() {
                        rt.spawn(async move {
                            if let Ok(res) = apply_harness_task_title(&base_c, &task_c, &clean).await
                            {
                                if res.updated {
                                    applied_c.store(true, Ordering::Release);
                                    emit_c(json!({
                                        "type": "task.updated",
                                        "root": base_c.to_string_lossy(),
                                        "taskId": task_c,
                                    }));
                                } else if res.state.as_ref().and_then(|s| s.title_source)
                                    == Some(mgs_protocol::TaskTitleSource::User)
                                {
                                    applied_c.store(true, Ordering::Release);
                                }
                            }
                            in_flight_c.store(false, Ordering::Release);
                        });
                    } else {
                        in_flight.store(false, Ordering::Release);
                    }
                }) as crate::drivers::types::OnStringCallback)
            } else {
                None
            };

            let on_effective_model = {
                let handle_em = Arc::clone(&handle_arc);
                Arc::new(move |upd: crate::drivers::types::EffectiveModelUpdate| {
                    if let Ok(mut g) = handle_em.lock() {
                        if let Some(m) = upd.model {
                            g.effective_model = Some(m);
                        }
                        if upd.fallback == Some(true) {
                            g.model_fallback = Some(true);
                        }
                    }
                })
            };

            let on_available_commands = self.inner.on_available_commands.as_ref().map(|cb| {
                let cb = Arc::clone(cb);
                let harness = input.target.harness;
                let rt_id = runtime_identity.clone();
                Arc::new(move |cmds: Vec<DriverSlashCommand>| {
                    cb(harness, from_driver_slash_commands(cmds), Some(&rt_id));
                }) as crate::drivers::types::OnAvailableCommandsCallback
            });

            let on_discovered_models = self.inner.on_discovered_models.as_ref().and_then(|cb| {
                let custom = custom_acp_runtime.as_ref()?;
                let cb = Arc::clone(cb);
                let agent_id = custom.agent.id.clone();
                Some(Arc::new(move |models: Vec<DiscoveredAcpModel>| {
                    cb(&agent_id, models);
                })
                    as crate::drivers::types::OnDiscoveredModelsCallback)
            });

            let on_delta = {
                let last_act = Arc::clone(&last_activity_at);
                let tc = Arc::clone(&trace_collector);
                let emit_d = Arc::clone(&self.inner.emit);
                let root_d = input.base.to_string_lossy().to_string();
                let task_d = input.task_id.clone();
                let run_d = input.run_id.clone();
                Arc::new(move |kind: DeltaChannel, text: &str| {
                    let now = now_ms();
                    last_act.store(now, Ordering::Relaxed);
                    if !text.is_empty()
                        && let Ok(mut c) = tc.lock()
                    {
                        match kind {
                            DeltaChannel::Thinking => c.observe_thinking_delta(Some(now)),
                            DeltaChannel::Text => c.observe_text_delta(Some(now)),
                        }
                    }
                    emit_d(json!({
                        "type": "run.delta",
                        "root": root_d,
                        "taskId": task_d,
                        "runId": run_d,
                        "kind": kind,
                        "text": text,
                    }));
                })
            };

            let on_trace_event = {
                let last_act = Arc::clone(&last_activity_at);
                let tc = Arc::clone(&trace_collector);
                Arc::new(move |ev: RunTraceEventPayload| {
                    last_act.store(now_ms(), Ordering::Relaxed);
                    if let Ok(mut c) = tc.lock() {
                        c.append(ev);
                    }
                })
            };

            let on_context_usage = {
                let tc = Arc::clone(&trace_collector);
                Arc::new(move |upd: crate::drivers::types::ContextUsageUpdate| {
                    if let Ok(mut c) = tc.lock() {
                        c.observe_context_usage(ContextUsageInput {
                            context_tokens: upd.context_tokens,
                            context_window: upd.context_window,
                            usage: upd.usage,
                        });
                    }
                })
            };

            let on_authoritative_totals = {
                let outs = Arc::clone(&runtime_outputs);
                let tc = Arc::clone(&trace_collector);
                Arc::new(move |totals: crate::drivers::types::DriverAuthoritativeTotals| {
                    if let Ok(mut g) = outs.lock() {
                        if totals.usage.is_some() {
                            g.authoritative_usage = totals.usage.clone();
                        }
                        if totals.turns_count.is_some() {
                            g.authoritative_turns_count = totals.turns_count;
                        }
                    }
                    if let Ok(mut c) = tc.lock() {
                        c.set_authoritative_totals(AuthoritativeTotalsInput {
                            usage: totals.usage,
                            cost_usd: totals.cost_usd,
                            turns_count: totals.turns_count,
                        });
                    }
                })
            };

            let on_reply_text = {
                let outs = Arc::clone(&runtime_outputs);
                Arc::new(move |text: &str| {
                    let clean = text.trim();
                    if !clean.is_empty()
                        && let Ok(mut g) = outs.lock()
                    {
                        g.reply_parts.push(clean.to_string());
                    }
                })
            };

            let on_replace_reply_text = {
                let outs = Arc::clone(&runtime_outputs);
                Arc::new(move |text: &str| {
                    let clean = text.trim();
                    if !clean.is_empty()
                        && let Ok(mut g) = outs.lock()
                    {
                        g.reply_parts.clear();
                        g.reply_parts.push(clean.to_string());
                    }
                })
            };

            let on_generated_media = {
                let outs = Arc::clone(&runtime_outputs);
                Arc::new(move |media: crate::drivers::types::CapturedGeneratedMedia| {
                    if let Ok(mut g) = outs.lock() {
                        g.captured_media.push(from_driver_media(media));
                    }
                })
            };

            let on_display_text = Arc::clone(&append_log);
            let on_warning = {
                let log_w = Arc::clone(&append_log);
                Arc::new(move |msg: &str| {
                    log_w(&format!("\n[warning] {msg}\n"));
                })
            };

            let approval_handler: crate::drivers::types::RunApprovalHandler = if is_review {
                Arc::new(|_: &DriverApprovalRequest| false)
            } else {
                let allowed_write_paths = if is_plan {
                    task_plan_path(&input.base, &input.task_id)
                        .ok()
                        .map(|p| vec![p.to_string_lossy().to_string()])
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                let policy_fn = create_run_approval_policy(
                    to_approval_permission_policy(permission_policy),
                    os_sandbox_active,
                    ApprovalPolicyOptions {
                        allowed_write_paths,
                    },
                );
                Arc::new(move |req: &DriverApprovalRequest| {
                    policy_fn(&to_approval_request(req))
                })
            };

            let on_elicitation_request: crate::drivers::types::RunElicitationHandler = {
                let broker = self.inner.elicitation_broker.clone();
                let rid = input.run_id.clone();
                Arc::new(move |req: DriverElicitationRequest| {
                    let broker = broker.clone();
                    let rid = rid.clone();
                    Box::pin(async move {
                        if is_ask {
                            return cancel_elicitation_payload();
                        }
                        if is_review && req.source != Some(ElicitationSource::CodexUserInput) {
                            return cancel_elicitation_payload();
                        }
                        broker
                            .request(&rid, to_elicitation_request_input(req))
                            .await
                            .unwrap_or_else(|_| cancel_elicitation_payload())
                    })
                })
            };

            let on_cancel_elicitation: crate::drivers::types::CancelElicitationHandler = {
                let broker = self.inner.elicitation_broker.clone();
                Arc::new(move |eid: &str, src: DriverElicitationResolveSource| {
                    broker.cancel(eid, from_driver_elicitation_resolve_source(src));
                })
            };

            let on_structured_questions = {
                let outs = Arc::clone(&runtime_outputs);
                Arc::new(move |fields: Vec<ElicitationField>| {
                    if let Ok(mut g) = outs.lock() {
                        g.structured_questions = fields;
                    }
                })
            };

            let attach_options = DriverAttachOptions {
                harness: input.target.harness,
                cwd: cwd.to_string_lossy().to_string(),
                prompt: effective_prompt,
                developer_instructions: (!downgraded_warm_switch)
                    .then(|| input.developer_instructions.clone())
                    .flatten(),
                prompt_without_role_prefix: (!downgraded_warm_switch)
                    .then(|| input.prompt_without_role_prefix.clone())
                    .flatten(),
                stdin_prompt: None,
                fallback_fresh_prompt: input.fallback_fresh_prompt,
                native_slash_prompt: effective_native_slash,
                fallback_native_slash_prompt: input.fallback_native_slash_prompt,
                input_attachments: effective_input_attachments,
                fallback_input_attachments: input.fallback_input_attachments,
                extra_dirs: input.extra_dirs,
                mcp_servers: input.mcp_servers,
                mcp_signature: input.mcp_signature,
                model: input.target.model.clone(),
                reasoning_effort: input.target.reasoning_effort,
                resumed_session_id: if effective_can_resume {
                    input.existing_cursor.as_ref().map(|c| c.session_id.clone())
                } else {
                    None
                },
                permission_policy,
                os_sandbox_active,
                target_model_info,
                structured_json_enabled: true,
                collect_session_title: input.collect_session_title,
                custom_acp_lookup: Some(Arc::clone(&self.inner.custom_acp_lookup)),
                on_activity,
                on_phase: Some(on_phase),
                on_protocol_setup_ms: Some(on_protocol_setup_ms),
                on_session_id,
                on_session_title,
                on_delta,
                on_trace_event,
                on_context_usage: Some(on_context_usage),
                on_authoritative_totals,
                on_reply_text,
                on_replace_reply_text: Some(on_replace_reply_text),
                on_generated_media: Some(on_generated_media),
                on_display_text,
                on_warning,
                on_effective_model: Some(on_effective_model),
                on_available_commands,
                on_discovered_models,
                on_approval_request: approval_handler,
                on_elicitation_request: Some(on_elicitation_request),
                on_cancel_elicitation: Some(on_cancel_elicitation),
                on_structured_questions: Some(on_structured_questions),
            };

            let raw_session: RunDriverSession = if let Some(worker) = leased_worker {
                match worker.connection {
                    WarmWorkerConnectionHandle::Codex(conn) => {
                        let codex_handle = conn.execute_turn(map_codex_attach_options(attach_options));
                        let (done, cancel_fn, graceful_fn, steer_fn) = codex_handle.into_parts();
                        let mapped_done =
                            Box::pin(async move { DriverRunResult::from(done.await) });
                        RunDriverSession::new(
                            RunDriverId::CodexAppServer,
                            capabilities.clone(),
                            mapped_done,
                            cancel_fn,
                            Some(graceful_fn),
                            Arc::new(|| {}),
                            Arc::new(String::new),
                            Some(steer_fn),
                        )
                    }
                    WarmWorkerConnectionHandle::Acp(conn) => {
                        let mut opts_acp = attach_options;
                        if let Some(ref custom) = custom_acp_runtime {
                            opts_acp.model = custom.bare_model.clone().unwrap_or_default();
                        }
                        let acp_handle = conn.execute_turn(map_acp_attach_options(opts_acp));
                        acp_handle_to_driver_session(
                            acp_handle,
                            capabilities.clone(),
                            downgraded_warm_switch,
                        )
                    }
                }
            } else {
                let mut child = ephemeral_child.take().unwrap();
                // For non-protocol mock/custom drivers that don't take stderr, if the driver
                // consumes stderr itself that's fine; `driver.attach` takes full ownership of `child`.
                if driver.id() == RunDriverId::Mock
                    && let Some(mut err_pipe) = child.stderr.take()
                {
                    let log_err = Arc::clone(&append_log);
                    let act_err = Arc::clone(&last_activity_at);
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        loop {
                            match err_pipe.read(&mut buf).await {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    act_err.store(now_ms(), Ordering::Relaxed);
                                    log_err(&String::from_utf8_lossy(&buf[..n]));
                                }
                            }
                        }
                    });
                }
                driver.attach(child, attach_options)
            };

            let (session_control, session_done) = LiveSessionControl::split_session(raw_session);
            if let Ok(mut g) = handle_arc.lock() {
                g.session = Some(session_control.clone());
            }

            // Per-action sliding idle + protective wall-clock timeout watchdog + elicitation TTL guard.
            let timeout_spec = resolve_run_timeouts(input.action, RunTimeoutOverrides::default());
            let elicitation_ttl_ms = resolve_elicitation_ttl_ms(None);
            let timeout_state = Arc::new(Mutex::new(TimeoutDetail::default()));
            let hibernation_state = Arc::new(Mutex::new(HibernationState::default()));

            let watchdog_handle = {
                let sup = self.clone();
                let run_id_w = input.run_id.clone();
                let handle_w = Arc::clone(&handle_arc);
                let session_w = session_control.clone();
                let last_act_w = Arc::clone(&last_activity_at);
                let timeout_w = Arc::clone(&timeout_state);
                let hibernate_w = Arc::clone(&hibernation_state);
                let log_w = Arc::clone(&append_log);
                let started_at_w = input.started_at;
                let idle_timeout_ms = timeout_spec.idle_timeout_ms;
                let max_duration_ms = timeout_spec.max_duration_ms;
                let interval_ms = (elicitation_ttl_ms / 3).clamp(50, 10_000);

                tokio::spawn(async move {
                    let mut interval = tokio::time::interval(Duration::from_millis(interval_ms));
                    interval.tick().await; // skip immediate first tick
                    loop {
                        interval.tick().await;
                        let (cancelled, waiting_count, status) = {
                            let g = handle_w.lock().unwrap_or_else(|e| e.into_inner());
                            (g.cancelled, g.waiting_elicitation_count, g.status)
                        };
                        if cancelled || status != RunStatus::Running {
                            return;
                        }
                        if timeout_w.lock().unwrap_or_else(|e| e.into_inner()).timed_out {
                            return;
                        }
                        let now = now_ms();
                        if (now - started_at_w).max(0) as u64 > max_duration_ms {
                            let msg = "运行超过最大时长上限，已自动终止";
                            {
                                let mut t = timeout_w.lock().unwrap_or_else(|e| e.into_inner());
                                t.timed_out = true;
                                t.reason = Some(WatchdogTimeoutReason::MaxDuration);
                                t.message = Some(msg.to_string());
                            }
                            log_w(&format!("\n[timeout] {msg}\n"));
                            sup.inner.elicitation_broker.clear_run(&run_id_w);
                            session_w.cancel();
                            let has_worker = sup
                                .inner
                                .state
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .worker_by_run_id
                                .contains_key(&run_id_w);
                            if has_worker {
                                sup.release_worker_for_run(&run_id_w, false, Some("timeout"));
                            } else {
                                kill_process_group_by_pid(child_pid);
                            }
                            return;
                        }

                        if waiting_count > 0 {
                            let pending_items = sup
                                .inner
                                .elicitation_broker
                                .list_pending_for_run(&run_id_w);
                            let Some(oldest) = pending_items.first() else {
                                last_act_w.store(now, Ordering::Relaxed);
                                continue;
                            };
                            if (now - oldest.requested_at).max(0) as u64 <= elicitation_ttl_ms {
                                last_act_w.store(now, Ordering::Relaxed);
                                continue;
                            }
                            let can_hibernate =
                                pending_items.iter().all(is_elicitation_hibernatable);
                            let broker_flush = sup.inner.elicitation_broker.clone();
                            let rid_flush = run_id_w.clone();
                            let flush_pending: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                                broker_flush
                                    .cancel_run_pending(&rid_flush, ElicitationResolveSource::Timeout);
                            });

                            if can_hibernate {
                                let questions: Vec<ElicitationField> = pending_items
                                    .iter()
                                    .flat_map(|item| item.fields.iter().cloned())
                                    .collect();
                                let supports_graceful = session_w.supports_graceful_interrupt();
                                {
                                    let mut hb =
                                        hibernate_w.lock().unwrap_or_else(|e| e.into_inner());
                                    hb.hibernated = true;
                                    hb.questions = questions;
                                    hb.clean = supports_graceful;
                                }
                                log_w("\n[hibernate] 等待回复超过阈值，正在休眠会话并释放工作区锁\n");
                                let hb_hard = Arc::clone(&hibernate_w);
                                let on_before_hard: Arc<dyn Fn() + Send + Sync> =
                                    Arc::new(move || {
                                        if let Ok(mut hb) = hb_hard.lock() {
                                            hb.clean = false;
                                        }
                                    });
                                let clean = session_w
                                    .graceful_interrupt(
                                        Some(4_000),
                                        Some(flush_pending),
                                        Some(on_before_hard),
                                    )
                                    .await;
                                if !clean {
                                    if let Ok(mut hb) = hibernate_w.lock() {
                                        hb.clean = false;
                                    }
                                    let has_worker = sup
                                        .inner
                                        .state
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .worker_by_run_id
                                        .contains_key(&run_id_w);
                                    if has_worker {
                                        sup.release_worker_for_run(
                                            &run_id_w,
                                            false,
                                            Some("hibernated_forced"),
                                        );
                                    } else {
                                        kill_process_group_by_pid(child_pid);
                                    }
                                }
                            } else {
                                let msg = "外部授权或敏感表单等待超时，已自动取消并释放工作区锁，请重新触发";
                                {
                                    let mut t =
                                        timeout_w.lock().unwrap_or_else(|e| e.into_inner());
                                    t.timed_out = true;
                                    t.reason = Some(WatchdogTimeoutReason::ElicitationTtl);
                                    t.message = Some(msg.to_string());
                                }
                                log_w(&format!("\n[timeout] {msg}\n"));
                                let clean = session_w
                                    .graceful_interrupt(Some(3_000), Some(flush_pending), None)
                                    .await;
                                if !clean {
                                    let has_worker = sup
                                        .inner
                                        .state
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .worker_by_run_id
                                        .contains_key(&run_id_w);
                                    if has_worker {
                                        sup.release_worker_for_run(
                                            &run_id_w,
                                            false,
                                            Some("elicitation_timeout"),
                                        );
                                    } else {
                                        kill_process_group_by_pid(child_pid);
                                    }
                                }
                            }
                            return;
                        }

                        let last_act = last_act_w.load(Ordering::Relaxed);
                        if (now - last_act).max(0) as u64 > idle_timeout_ms {
                            let msg = "运行长时间无输出，已自动终止";
                            {
                                let mut t = timeout_w.lock().unwrap_or_else(|e| e.into_inner());
                                t.timed_out = true;
                                t.reason = Some(WatchdogTimeoutReason::Idle);
                                t.message = Some(msg.to_string());
                            }
                            log_w(&format!("\n[timeout] {msg}\n"));
                            sup.inner.elicitation_broker.clear_run(&run_id_w);
                            session_w.cancel();
                            let has_worker = sup
                                .inner
                                .state
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .worker_by_run_id
                                .contains_key(&run_id_w);
                            if has_worker {
                                sup.release_worker_for_run(&run_id_w, false, Some("timeout"));
                            } else {
                                kill_process_group_by_pid(child_pid);
                            }
                            return;
                        }
                    }
                })
            };

            let review_meta = input.review.as_ref().map(|rev| ReviewLaunchMeta {
                mode: rev.mode,
                keys: rev.keys.clone(),
                snapshot_coverage: rev.input.snapshot.as_ref().map(|s| s.coverage),
            });

            let commit_start_opts = FinalizeRunStartCommitOptions {
                child_pid: initial_run_record.child_pid,
                child_identity: initial_run_record.child_identity.clone(),
                consume_queued_turn_id: input.consume_queued_turn_id.clone(),
            };

            Ok(LaunchedRunContext {
                review_copy: review_copy.take(),
                review_meta,
                run_id: input.run_id.clone(),
                handle: handle_arc,
                session_control,
                session_done: Mutex::new(Some(session_done)),
                driver_id: driver.id(),
                initial_run_record: initial_run_record.clone(),
                dispatch_seq,
                worker_mode,
                trace_collector,
                watchdog_handle,
                protocol_setup_ms,
                timeout_state,
                hibernation_state,
                runtime_outputs,
                summary_signal: input.summary_signal,
                check_reuse_tracker,
                commit_start_params: (
                    input.base.clone(),
                    input.task_id.clone(),
                    input.run_id.clone(),
                    commit_start_opts,
                ),
            })
        }
        .await;

        match launch_res {
            Ok(ctx) => Ok(ctx),
            Err(err) => {
                if let Some(rc) = review_copy {
                    rc.dispose();
                }
                let has_worker = self
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .worker_by_run_id
                    .contains_key(&input.run_id);
                if has_worker {
                    self.release_worker_for_run(&input.run_id, false, Some("launch_error"));
                } else {
                    kill_process_group_by_pid(spawned_child_pid);
                }
                self.inner.elicitation_broker.clear_run(&input.run_id);
                if let Some(mut lease) = lock_lease_opt {
                    lease.release();
                } else if let Some(h) = self.get_run_handle(&input.run_id)
                    && let Ok(mut g) = h.lock()
                    && let Some(mut lease) = g.lock_lease.take()
                {
                    lease.release();
                }
                self.evict_run(&input.run_id, Some(&task_key));
                if run_persisted && !marked_failed_on_abort {
                    let mut failed_record = initial_run_record;
                    failed_record.status = RunStatus::Failed;
                    failed_record.ended_at = Some(now_ms());
                    failed_record.error_summary = Some(err.message.clone());
                    let _ = upsert_task_run(
                        &input.base,
                        &input.task_id,
                        failed_record,
                        UpsertTaskRunOptions::default(),
                    )
                    .await;
                }
                Err(err)
            }
        }
    }
}
