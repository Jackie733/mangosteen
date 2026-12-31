//! Unified L1 `HubExecutor`, worker pool, turn queue, post-run pipeline, and run supervisor.
//!
//! Mirrors `src/hub/executor.ts` and exposes all 10 submodules under `executor/`.
//! Also implements concrete Wave 2 bridges for `HandoffExecutorBridge`,
//! `PromoteExecutorBridge`, and `AutomationAskExecutor`.

pub mod check_reuse;
pub mod delivery_summarizer;
pub mod post_run_pipeline;
pub mod review_retry;
pub mod review_workspace;
pub mod run_supervisor;
pub mod session_coordinator;
pub mod turn_queue;
pub mod types;
pub mod worker_pool;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use mgs_core::attachments::{attachment_file_name, task_attachments_dir};
use mgs_core::engine::{
    AppendTaskMessageInput, EnsureTaskWorktreeMountedOptions, GetTaskDiffOptions,
    InspectTaskWorktreeOptions, RecycleIdleCleanWorktreesOptions, ResolveTaskCodeRootOptions,
    RunTaskChecksOptions, RuntimeTaskSignals, append_task_message, delete_worktree_snapshot_ref,
    ensure_task_worktree_mounted, get_task_diff, inspect_task_worktree, is_general_workspace_meta,
    is_task_auto_title_eligible, list_recent_commit_subjects, list_upstream_changed_files,
    make_run_id, read_project_meta, read_task_state, record_native_compaction_cursor,
    recycle_idle_clean_worktrees, resolve_task_code_root, resolve_workspace_kind, review_ref_name,
    run_task_checks, task_handoff_path, task_runs_dir,
};
use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_file, atomic_write_json, canonical_root, read_bounded_text,
    read_json_strict,
};
use mgs_core::review_evidence::select_review;
use mgs_core::validate::validate_model_target;
use mgs_git::capture_git_sync_baseline;
use mgs_protocol::{
    AgentAction, AgentRunRecord, AttachmentMeta, DeliverySuggestResponse, DriverOsSandboxMode,
    ElicitationResponsePayload, HarnessId, MAX_HANDOFF_BYTES, MangosteenError, MangosteenErrorCode,
    MangosteenResult, ModelTarget, PendingElicitationItem, RunBillingMode, RunContextSnapshot,
    RunHandoffMode, RunRouteCandidate, RunTargetSnapshot, RunTraceEvent, SlashCommandKind,
    TaskChecksSnapshot, TaskInteractionMode, TaskMessageRole, resolve_configured_output_language,
};
use serde_json::{Value, json};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;

use crate::automations::ask::{
    AutomationAskExecutor, AutomationConsultEvent, AutomationConsultEventKind,
};
use crate::context_brief::{
    BuildLivingHandoffInput, UpstreamBaseDriftReport, WorkspaceSignalSummary,
    build_living_handoff_markdown, detect_external_code_changes,
};
use crate::drivers::acp_profiles::is_protocol_only_harness;
use crate::drivers::registry::RunDriverRegistry;
use crate::drivers::types::{
    DriverInputAttachment, DriverResolveContext, NativeSlashPromptPayload,
};
use crate::elicitation_broker::{
    ElicitationBroker, ElicitationBrokerCallbacks, ElicitationLookupResult,
    ElicitationResolvedPayload, ResolveElicitationInput,
};
use crate::handoff::{
    BoxExclusiveTaskOp, BoxHandoffFuture, HandoffDispatchTurnInput, HandoffExecutorBridge,
};
use crate::harness_catalog::{DiscoveredCustomAcpModel, HarnessCatalog, HarnessCatalogOptions};
use crate::harness_slash_commands::match_native_harness_slash_command;
use crate::mcp_config::resolve_effective_mcp_servers;
use crate::media_ingest::snapshot_trusted_run_images;
use crate::model_visibility::is_harness_disabled;
use crate::pricing::{
    ResolveQuotaPoolOptions, estimate_tokens, resolve_model_spec, resolve_quota_pool,
};
use crate::promote::{
    BoxPromoteExclusiveOp, BoxPromoteFuture, PromoteDispatchTurnInput, PromoteExecutorBridge,
};
use crate::prompt::{
    DeliverySummaryPromptInput, MountedMcpServerRef, OraclePromptInput, TurnPromptInput,
    build_delivery_summary_prompt_with_metrics, build_oracle_prompt_with_metrics,
    build_turn_prompt_with_metrics, prompt_budget_bytes,
};
use crate::registry::read_hub_config;
use crate::routing::{
    PickEligibleTargetInput, pick_eligible_target, resolve_conversation_target,
    resolve_runtime_identity, resolve_target_variant, target_block_reason,
};
use crate::telemetry::summarize_telemetry;
use crate::types::HarnessInfo;

use self::delivery_summarizer::{
    DeliverySummarizer, DeliverySummarizerDeps, SummarizeDeliveryOptions,
};
use self::post_run_pipeline::{
    AttachCompletionInput, DrainNextQueuedTurnFn, FallbackDeterministicCompactFn, PostRunPipeline,
    PostRunPipelineDeps, ResolveSummaryWaiterFn, StartRunFn,
};
use self::review_retry::{
    ResolvedReviewRetry, parse_review_retry, resolve_review_retry, unavailable_review,
};
use self::review_workspace::{PrepareReviewOptions, ReviewMode, prepare_review};
use self::run_supervisor::{
    CancelTaskRunOptions, CompactCodexThreadOptions, ExecutionKeyInput, LaunchRunInput,
    RunSupervisor, RunSupervisorDeps,
};
use self::session_coordinator::{ResolveSessionInput, SessionCoordinator};
use self::turn_queue::{
    ConsultTaskFn, NativeCompactOutcome, NativeCompactRequest, TryNativeCompactFn, TurnDispatcher,
    TurnDispatcherDeps, bridge_cancellation_to_watch,
};
use self::types::{
    DispatchMode, ExecutorEventEmitter, GetHubPreferencesFn, HubPreferences,
    IDLE_WORKTREE_SWEEP_MS, ProviderSessionSummary, StartRunOptions, make_task_key, now_ms,
    to_driver_harness_info,
};
use self::worker_pool::WorkerPoolStats;

pub use self::delivery_summarizer::SummarizeDeliveryOptions as DeliverySummarizeOptions;
pub use self::run_supervisor::CancelTaskRunOptions as ExecutorCancelOptions;
pub use self::types::{
    ActiveRunSummary, ConsultTaskInput, ConsultTaskResult, DispatchTurnInput, DispatchTurnKind,
    DispatchTurnResult, HubExecutorOptions, LiveRunHandle, PipelinePhaseName, PipelinePhaseState,
    TaskContextPreview,
};

#[derive(Debug, Clone, Default)]
pub struct ManualTaskChecksOptions {
    pub check_ids: Option<Vec<String>>,
    pub post_system_message: bool,
    pub force_fresh: bool,
}

#[derive(Debug, Clone, Default)]
pub struct PreviewNextTurnContextOptions {
    pub target: Option<ModelTarget>,
    pub mode: Option<TaskInteractionMode>,
    pub user_text: Option<String>,
}

struct ListenersState {
    next_id: u64,
    map: HashMap<u64, ExecutorEventEmitter>,
}

type PendingReviewRetryShared = tokio::sync::watch::Receiver<Option<MangosteenResult<String>>>;

struct HubExecutorInner {
    listeners: Mutex<ListenersState>,
    automation_events: broadcast::Sender<AutomationConsultEvent>,
    pending_review_retries: Mutex<HashMap<String, PendingReviewRetryShared>>,
    driver_registry: RunDriverRegistry,
    get_hub_preferences: GetHubPreferencesFn,
    harness_catalog: HarnessCatalog,
    elicitation_broker: ElicitationBroker,
    supervisor: RunSupervisor,
    sessions: SessionCoordinator,
    turns: OnceLock<TurnDispatcher>,
    delivery_summarizer: OnceLock<DeliverySummarizer>,
    pipeline: OnceLock<PostRunPipeline>,
    sweep_handle: Mutex<Option<JoinHandle<()>>>,
}

/// Unified L1 Mangosteen Hub execution engine.
/// Cloneable handle backed by `Arc` so it can be shared across HTTP/WS routes,
/// Feishu channels, Automations, Handoff, and Promotion orchestrators.
#[derive(Clone)]
pub struct HubExecutor {
    inner: Arc<HubExecutorInner>,
}

impl Default for HubExecutor {
    fn default() -> Self {
        Self::new(HubExecutorOptions::default())
    }
}

impl HubExecutor {
    pub fn new(options: HubExecutorOptions) -> Self {
        let driver_registry = options.driver_registry.unwrap_or_default();
        let get_hub_preferences: GetHubPreferencesFn =
            options.get_hub_preferences.unwrap_or_else(|| {
                Arc::new(|| {
                    let cfg = read_hub_config();
                    HubPreferences {
                        output_language: cfg.output_language,
                        model_visibility: cfg.model_visibility,
                        observability: cfg.observability,
                    }
                })
            });

        let listeners = Mutex::new(ListenersState {
            next_id: 1,
            map: HashMap::new(),
        });
        if let Some(cb) = options.on_broadcast {
            let mut g = listeners.lock().unwrap();
            let id = g.next_id;
            g.next_id += 1;
            g.map.insert(id, cb);
        }

        let (automation_events, _) = broadcast::channel(256);

        // Two-step Arc initialization via `Arc::new_cyclic` so callbacks inside
        // `HarnessCatalog`, `ElicitationBroker`, and `RunSupervisor` can emit events
        // through `HubExecutorInner` without reference leaks.
        let inner = Arc::new_cyclic(|weak_inner: &std::sync::Weak<HubExecutorInner>| {
            let emit_for_catalog = weak_inner.clone();
            let prefs_for_catalog = Arc::clone(&get_hub_preferences);
            let harness_catalog = HarnessCatalog::new(HarnessCatalogOptions {
                initial_harnesses: options.initial_harnesses,
                harness_probe: options.harness_probe,
                discovery_deps: None,
                is_harness_disabled: Some(Arc::new(move |id| {
                    is_harness_disabled(prefs_for_catalog().model_visibility.as_ref(), id)
                })),
                on_change: Arc::new(move || {
                    if let Some(arc) = emit_for_catalog.upgrade() {
                        Self::emit_on(
                            &arc,
                            json!({ "type": "hub.updated", "reason": "harnesses" }),
                        );
                    }
                }),
            });

            let weak_elicit_count = weak_inner.clone();
            let weak_elicit_req = weak_inner.clone();
            let weak_elicit_res = weak_inner.clone();
            let elicitation_broker = ElicitationBroker::new(ElicitationBrokerCallbacks {
                on_pending_count_changed: Some(Arc::new(move |run_id, next_count, _prev_count| {
                    if let Some(arc) = weak_elicit_count.upgrade() {
                        arc.supervisor
                            .set_waiting_elicitation_count(run_id, next_count);
                    }
                })),
                on_requested: Some(Arc::new(move |item, waiting_count| {
                    if let Some(arc) = weak_elicit_req.upgrade() {
                        Self::emit_on(
                            &arc,
                            json!({
                                "type": "elicitation.pending",
                                "item": item,
                                "waitingElicitationCount": waiting_count,
                            }),
                        );
                        let task_title = read_task_state(Path::new(&item.root), &item.task_id)
                            .ok()
                            .filter(|s| !s.title.is_empty())
                            .map(|s| s.title)
                            .unwrap_or_else(|| item.task_id.clone());
                        Self::emit_on(
                            &arc,
                            json!({
                                "type": "task.attention",
                                "kind": "elicitation",
                                "root": item.root,
                                "taskId": item.task_id,
                                "taskTitle": task_title,
                                "title": "Mangosteen · 需要你确认信息",
                                "body": item.message,
                                "at": now_ms(),
                            }),
                        );
                    }
                })),
                on_resolved: Some(Arc::new(move |payload| {
                    if let Some(arc) = weak_elicit_res.upgrade() {
                        let mut ev = serde_json::to_value(payload).unwrap_or_else(|_| json!({}));
                        if let Some(obj) = ev.as_object_mut() {
                            obj.insert("type".into(), json!("elicitation.resolved"));
                        }
                        Self::emit_on(&arc, ev);
                    }
                })),
            });

            let weak_sup_emit = weak_inner.clone();
            let weak_sup_cmds = weak_inner.clone();
            let weak_sup_models = weak_inner.clone();
            let supervisor = RunSupervisor::new(RunSupervisorDeps {
                driver_registry: driver_registry.clone(),
                elicitation_broker: elicitation_broker.clone(),
                emit: Arc::new(move |ev| {
                    if let Some(arc) = weak_sup_emit.upgrade() {
                        Self::emit_on(&arc, ev);
                    }
                }),
                on_available_commands: Some(Arc::new(move |harness, cmds, runtime_id| {
                    if let Some(arc) = weak_sup_cmds.upgrade() {
                        arc.harness_catalog
                            .update_slash_commands(harness, &cmds, runtime_id);
                    }
                })),
                on_discovered_models: Some(Arc::new(move |agent_id, models| {
                    if let Some(arc) = weak_sup_models.upgrade() {
                        let mapped: Vec<DiscoveredCustomAcpModel> = models
                            .into_iter()
                            .map(|m| DiscoveredCustomAcpModel {
                                id: m.id,
                                label: m.label,
                            })
                            .collect();
                        arc.harness_catalog
                            .update_discovered_custom_acp_models(agent_id, &mapped);
                    }
                })),
                worker_pool_options: options.worker_pool_options,
                custom_acp_lookup: None,
            });

            HubExecutorInner {
                listeners,
                automation_events,
                pending_review_retries: Mutex::new(HashMap::new()),
                driver_registry,
                get_hub_preferences,
                harness_catalog,
                elicitation_broker,
                supervisor,
                sessions: SessionCoordinator::new(),
                turns: OnceLock::new(),
                delivery_summarizer: OnceLock::new(),
                pipeline: OnceLock::new(),
                sweep_handle: Mutex::new(None),
            }
        });

        let exec = Self { inner };

        // Wire sub-components using `Weak<HubExecutorInner>` so dropping `HubExecutor` frees everything cleanly.
        let weak_for_start = Arc::downgrade(&exec.inner);
        let start_run_fn: StartRunFn = Arc::new(move |opts: StartRunOptions| {
            let weak = weak_for_start.clone();
            Box::pin(async move {
                let Some(inner) = weak.upgrade() else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "HubExecutor 已关闭",
                    ));
                };
                HubExecutor { inner }.start_run_internal(opts).await
            })
        });

        let weak_for_consult = Arc::downgrade(&exec.inner);
        let consult_fn: ConsultTaskFn = Arc::new(move |root, task_id, input| {
            let weak = weak_for_consult.clone();
            Box::pin(async move {
                let Some(inner) = weak.upgrade() else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "HubExecutor 已关闭",
                    ));
                };
                HubExecutor { inner }
                    .consult_task(&root, &task_id, input)
                    .await
            })
        });

        let weak_for_compact = Arc::downgrade(&exec.inner);
        let try_native_compact_fn: TryNativeCompactFn = Arc::new(move |base, task_id, req| {
            let weak = weak_for_compact.clone();
            Box::pin(async move {
                let Some(inner) = weak.upgrade() else {
                    return Ok(NativeCompactOutcome {
                        handled: false,
                        kind: None,
                        run_id: None,
                    });
                };
                HubExecutor { inner }
                    .try_native_compact(&base, &task_id, req)
                    .await
            })
        });

        let weak_emit_turns = Arc::downgrade(&exec.inner);
        let turns = TurnDispatcher::new(TurnDispatcherDeps {
            supervisor: exec.inner.supervisor.clone(),
            emit: Arc::new(move |ev| {
                if let Some(arc) = weak_emit_turns.upgrade() {
                    Self::emit_on(&arc, ev);
                }
            }),
            start_run: Arc::clone(&start_run_fn),
            consult_task: Some(consult_fn),
            try_native_compact: Some(try_native_compact_fn),
        });
        let _ = exec.inner.turns.set(turns.clone());

        let drain_fn: DrainNextQueuedTurnFn = {
            let turns_drain = turns.clone();
            Arc::new(move |root: PathBuf, task_id: String| {
                let t = turns_drain.clone();
                Box::pin(async move {
                    t.drain_next_queued_turn(&root, &task_id).await;
                })
            })
        };

        let weak_harnesses = Arc::downgrade(&exec.inner);
        let weak_vis = Arc::downgrade(&exec.inner);
        let delivery_summarizer = DeliverySummarizer::new(DeliverySummarizerDeps {
            supervisor: exec.inner.supervisor.clone(),
            get_harnesses_snapshot: Arc::new(move || {
                weak_harnesses
                    .upgrade()
                    .map(|a| a.harness_catalog.snapshot())
                    .unwrap_or_default()
            }),
            get_model_visibility: Arc::new(move || {
                weak_vis
                    .upgrade()
                    .and_then(|a| (a.get_hub_preferences)().model_visibility)
            }),
            start_run: Arc::clone(&start_run_fn),
            drain_next_queued_turn: Arc::clone(&drain_fn),
        });
        let _ = exec
            .inner
            .delivery_summarizer
            .set(delivery_summarizer.clone());

        let resolve_waiter_fn: ResolveSummaryWaiterFn = Arc::new(move |tok, comp| {
            delivery_summarizer.resolve_waiter(tok, comp);
        });
        let fallback_compact_fn: FallbackDeterministicCompactFn = {
            let turns_c = turns;
            Arc::new(move |base: PathBuf, task_id: String| {
                let t = turns_c.clone();
                Box::pin(async move { t.run_deterministic_compaction(&base, &task_id, None).await })
            })
        };

        let weak_emit_pipe = Arc::downgrade(&exec.inner);
        let pipeline = PostRunPipeline::new(PostRunPipelineDeps {
            supervisor: exec.inner.supervisor.clone(),
            sessions: exec.inner.sessions,
            elicitation_broker: exec.inner.elicitation_broker.clone(),
            emit: Arc::new(move |ev| {
                if let Some(arc) = weak_emit_pipe.upgrade() {
                    Self::emit_on(&arc, ev);
                }
            }),
            start_run: start_run_fn,
            drain_next_queued_turn: drain_fn,
            resolve_summary_waiter: resolve_waiter_fn,
            fallback_deterministic_compact: Some(fallback_compact_fn),
        });
        let _ = exec.inner.pipeline.set(pipeline);

        exec
    }

    fn emit_on(inner: &HubExecutorInner, event: Value) {
        // Fan out to AutomationAskExecutor subscribers when relevant.
        if let Some(obj) = event.as_object()
            && let (Some(ev_type), Some(root_str), Some(task_id)) = (
                obj.get("type").and_then(Value::as_str),
                obj.get("root").and_then(Value::as_str),
                obj.get("taskId").and_then(Value::as_str),
            )
        {
            let kind = match ev_type {
                "run.ended" => Some(AutomationConsultEventKind::RunEnded),
                "task.updated" => Some(AutomationConsultEventKind::TaskUpdated),
                _ => None,
            };
            if let Some(kind) = kind {
                let _ = inner.automation_events.send(AutomationConsultEvent {
                    kind,
                    root: PathBuf::from(root_str),
                    task_id: task_id.to_string(),
                });
            }
        }

        let callbacks: Vec<ExecutorEventEmitter> = {
            let guard = inner.listeners.lock().unwrap_or_else(|e| e.into_inner());
            guard.map.values().cloned().collect()
        };
        for cb in callbacks {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| cb(event.clone())));
        }
    }

    /// Subscribes to live executor broadcast events; returns an unsubscribe closure.
    pub fn subscribe(&self, listener: ExecutorEventEmitter) -> Box<dyn FnOnce() + Send> {
        let id = {
            let mut guard = self
                .inner
                .listeners
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let id = guard.next_id;
            guard.next_id += 1;
            guard.map.insert(id, listener);
            id
        };
        let weak = Arc::downgrade(&self.inner);
        Box::new(move || {
            if let Some(arc) = weak.upgrade() {
                let mut guard = arc.listeners.lock().unwrap_or_else(|e| e.into_inner());
                guard.map.remove(&id);
            }
        })
    }

    pub fn get_pipeline_phase(&self, root: &Path, task_id: &str) -> Option<PipelinePhaseState> {
        self.inner.supervisor.get_pipeline_phase(root, task_id)
    }

    pub fn start_harness_discovery(&self) {
        self.inner.harness_catalog.start();
    }

    pub fn get_harnesses_snapshot(&self) -> Vec<HarnessInfo> {
        self.inner.harness_catalog.snapshot()
    }

    pub async fn refresh_harnesses(&self) -> Vec<HarnessInfo> {
        self.inner.harness_catalog.refresh().await
    }

    pub fn trigger_harnesses_check(&self) {
        self.inner.harness_catalog.check_now();
    }

    pub async fn get_installed_harness_ids(&self) -> HashSet<HarnessId> {
        self.inner.harness_catalog.installed_ids().await
    }

    pub fn start_background_sweep(&self, get_roots: Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>) {
        let mut slot = self
            .inner
            .sweep_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if slot.is_some() {
            return;
        }
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let exec = self.clone();
        *slot = Some(rt.spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(IDLE_WORKTREE_SWEEP_MS));
            interval.tick().await;
            loop {
                interval.tick().await;
                let roots = get_roots();
                for root in roots {
                    let active_ids = exec.get_active_task_ids_for_root(&root);
                    let root_for_active = root.clone();
                    let sup_active = exec.inner.supervisor.clone();
                    let root_for_lock = root.clone();
                    let exec_for_lock = exec.clone();
                    let root_for_evict = root.clone();
                    let exec_for_evict = exec.clone();
                    let _ = recycle_idle_clean_worktrees(
                        &root,
                        RecycleIdleCleanWorktreesOptions {
                            active_task_ids: Some(active_ids),
                            is_task_active: Some(Arc::new(move |tid: &str| {
                                sup_active.is_task_busy(&root_for_active, tid, true)
                            })),
                            with_task_lock: Some(Arc::new(move |tid: String, op| {
                                let e = exec_for_lock.clone();
                                let r = root_for_lock.clone();
                                Box::pin(async move {
                                    e.with_exclusive_task_lock(
                                        &r,
                                        &tid,
                                        "任务正在运行，跳过空闲工作区回收",
                                        move || op,
                                    )
                                    .await
                                })
                            })),
                            now: None,
                            override_idle_hours: None,
                            on_before_recycle_task: Some(Arc::new(move |tid: &str| {
                                exec_for_evict.evict_task_workers(
                                    &root_for_evict,
                                    tid,
                                    Some("idle_recycle"),
                                );
                            })),
                        },
                    )
                    .await;
                }
            }
        }));
    }

    pub fn is_task_busy(&self, root: &Path, task_id: &str, ignore_exclusive: bool) -> bool {
        self.inner
            .supervisor
            .is_task_busy(root, task_id, ignore_exclusive)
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
        self.inner
            .supervisor
            .with_exclusive_task_lock(root, task_id, busy_message, f)
            .await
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
        self.inner
            .supervisor
            .with_task_drain_lock(root, task_id, skip_post_run_worktree, wait_for_settle_ms, f)
            .await
    }

    /// Runs project checks manually under the exclusive task lock with live `checks`
    /// pipeline phase broadcasting and cancellation support.
    pub async fn run_manual_task_checks(
        &self,
        root: &Path,
        task_id: &str,
        opts: ManualTaskChecksOptions,
    ) -> MangosteenResult<TaskChecksSnapshot> {
        let base = canonical_root(root)?;
        let task_key = make_task_key(&base, task_id);
        let phase_run_id = format!("chk-{:x}", now_ms());

        let result = self
            .inner
            .supervisor
            .with_exclusive_task_lock(
                &base,
                task_id,
                "当前任务正在运行，请等待当前运行结束后再执行检查",
                || async {
                    let cancel_token = self
                        .inner
                        .supervisor
                        .begin_pipeline_cancellation_scope(&task_key);
                    self.inner.supervisor.set_pipeline_phase(
                        &base,
                        task_id,
                        &phase_run_id,
                        PipelinePhaseName::Checks,
                        None,
                    );

                    let sup_cb = self.inner.supervisor.clone();
                    let base_cb = base.clone();
                    let task_cb = task_id.to_string();
                    let phase_cb = phase_run_id.clone();

                    let signal_rx = bridge_cancellation_to_watch((*cancel_token).clone());
                    let check_res = run_task_checks(
                        &base,
                        task_id,
                        RunTaskChecksOptions {
                            check_ids: opts.check_ids,
                            post_system_message: opts.post_system_message,
                            force_fresh: opts.force_fresh,
                            timeout_ms: None,
                            on_check_start: Some(Arc::new(move |info| {
                                sup_cb.set_pipeline_phase(
                                    &base_cb,
                                    &task_cb,
                                    &phase_cb,
                                    PipelinePhaseName::Checks,
                                    Some(&info.name),
                                );
                            })),
                            signal: Some(signal_rx),
                            reusable_results: None,
                        },
                    )
                    .await;

                    self.inner
                        .supervisor
                        .end_pipeline_cancellation_scope(&task_key, &cancel_token);

                    let snapshot = check_res?;
                    if let Ok(latest_state) = read_task_state(&base, task_id) {
                        let insp = inspect_task_worktree(
                            &base,
                            task_id,
                            InspectTaskWorktreeOptions {
                                sync_index: false,
                                ..Default::default()
                            },
                        )
                        .await
                        .ok();
                        let ws = insp.map(|i| WorkspaceSignalSummary {
                            branch: i.branch,
                            base_branch: latest_state.worktree.base_branch.clone(),
                            dirty: Some(i.dirty),
                            diff_stats: Some(i.diff_stats),
                            changed_files: i.changed_files,
                            code_tree_hash: i.code_tree_hash,
                            behind_commits: Some(i.behind_commits),
                            current_base_branch_head: i.current_base_branch_head,
                            upstream_changed_files: None,
                        });
                        if let Ok(handoff_path) = task_handoff_path(&base, task_id) {
                            let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
                                project_root: &base,
                                task: &latest_state,
                                workspace: ws.as_ref(),
                                recent_commit_subjects: None,
                                recent_commands: None,
                            });
                            let _ = atomic_write_file(
                                &handoff_path,
                                &md,
                                AtomicWriteOptions::non_durable(),
                            );
                        }
                    }
                    Ok(snapshot)
                },
            )
            .await;

        // Clear phase AFTER releasing exclusive_ops so subscribers reacting to `phase: null`
        // immediately observe `isRunning: false`.
        self.inner
            .supervisor
            .clear_pipeline_phase(&base, task_id, &phase_run_id);
        result
    }

    pub fn get_live_run_count(&self) -> usize {
        self.inner.supervisor.get_live_run_count()
    }

    /// Includes the post-run phase while the reply is still being persisted.
    pub fn is_run_active(&self, run_id: &str) -> bool {
        self.inner.supervisor.get_run_handle(run_id).is_some()
    }

    pub fn get_active_task_ids_for_root(&self, root: &Path) -> HashSet<String> {
        self.inner.supervisor.get_active_task_ids_for_root(root)
    }

    pub fn get_runtime_signals_for_root(&self, root: &Path) -> HashMap<String, RuntimeTaskSignals> {
        self.inner.supervisor.get_runtime_signals_for_root(root)
    }

    pub fn list_active_runs(&self, root: Option<&Path>) -> Vec<ActiveRunSummary> {
        self.inner.supervisor.list_active_runs(root)
    }

    pub fn list_pending_elicitations(&self, root: Option<&Path>) -> Vec<PendingElicitationItem> {
        let root_str = root.map(|r| {
            canonical_root(r)
                .unwrap_or_else(|_| r.to_path_buf())
                .to_string_lossy()
                .to_string()
        });
        self.inner
            .elicitation_broker
            .list_pending(root_str.as_deref(), None)
    }

    pub fn get_elicitation_status(&self, elicitation_id: &str) -> ElicitationLookupResult {
        self.inner.elicitation_broker.get_status(elicitation_id)
    }

    pub fn resolve_elicitation(
        &self,
        run_id: &str,
        elicitation_id: &str,
        payload: ElicitationResponsePayload,
        resolved_by: Option<String>,
    ) -> MangosteenResult<ElicitationResolvedPayload> {
        self.inner
            .elicitation_broker
            .resolve(ResolveElicitationInput {
                run_id: run_id.to_string(),
                elicitation_id: elicitation_id.to_string(),
                response: payload,
                root: None,
                resolved_by,
            })
    }

    pub fn read_run_log(&self, root: &Path, task_id: &str, run_id: &str) -> String {
        self.inner.supervisor.read_run_log(root, task_id, run_id)
    }

    pub fn read_run_trace(
        &self,
        root: &Path,
        task_id: &str,
        run_id: &str,
    ) -> (Vec<RunTraceEvent>, bool) {
        self.inner.supervisor.read_run_trace(root, task_id, run_id)
    }

    pub fn read_run_context(
        &self,
        root: &Path,
        task_id: &str,
        run_id: &str,
    ) -> Option<RunContextSnapshot> {
        let base = canonical_root(root).ok()?;
        let runs_dir = task_runs_dir(&base, task_id).ok()?;
        let context_path = runs_dir.join(format!("{run_id}.context.json"));
        if !context_path.exists() {
            return None;
        }
        read_json_strict::<RunContextSnapshot>(&context_path, 2 * 1024 * 1024).ok()
    }

    pub async fn preview_next_turn_context(
        &self,
        root: &Path,
        task_id: &str,
        opts: PreviewNextTurnContextOptions,
    ) -> MangosteenResult<TaskContextPreview> {
        let base = canonical_root(root)?;
        let harnesses = self.get_harnesses_snapshot();
        let project_meta = read_project_meta(&base)?;
        let workspace_kind = resolve_workspace_kind(Some(&project_meta));
        let is_general = is_general_workspace_meta(Some(&project_meta));
        let task = read_task_state(&base, task_id)?;
        let code_root = resolve_task_code_root(
            &base,
            &task.worktree,
            Some(task_id),
            ResolveTaskCodeRootOptions::default(),
        )?;
        let effective_mode = opts.mode.unwrap_or(task.mode);
        let hub_prefs = (self.inner.get_hub_preferences)();
        let requested_target = opts.target.unwrap_or_else(|| {
            resolve_conversation_target(&harnesses, &task.runs, hub_prefs.model_visibility.as_ref())
        });
        let target = resolve_target_variant(&requested_target, &harnesses);
        let effective_mcp =
            resolve_effective_mcp_servers((!is_general).then_some(base.as_path()), None);
        let att_dir = task_attachments_dir(&base, task_id)?;
        let extra_dirs = vec![att_dir.to_string_lossy().to_string()];
        let preview_action = if effective_mode == TaskInteractionMode::Plan {
            AgentAction::Plan
        } else {
            AgentAction::Turn
        };
        let target_harness_info = harnesses.iter().find(|h| h.id == target.harness);
        let preview_key_input = ExecutionKeyInput {
            root: &base,
            task_id,
            code_root: &code_root,
            extra_dirs: &extra_dirs,
            mcp_signature: &effective_mcp.signature,
            target: &target,
            target_harness_info,
            action: preview_action,
            workspace_kind: Some(workspace_kind),
        };
        let reuse_key = self.inner.supervisor.execution_key(&preview_key_input);
        let warm_switch_from = self
            .inner
            .supervisor
            .resolve_warm_plan_switch_reuse_key(&preview_key_input);
        let session_ctx = self.inner.sessions.resolve_session(ResolveSessionInput {
            task: &task,
            action: preview_action,
            target: &target,
            harnesses: &harnesses,
            force_fresh_handoff: false,
            reuse_key: reuse_key.as_deref(),
            warm_switch_from_reuse_key: warm_switch_from.as_deref(),
        });

        let insp = if is_general {
            None
        } else {
            inspect_task_worktree(
                &base,
                task_id,
                InspectTaskWorktreeOptions {
                    sync_index: false,
                    ..Default::default()
                },
            )
            .await
            .ok()
        };
        let upstream_changed_files = if !is_general
            && let Some(ref i) = insp
            && i.behind_commits > 0
            && let (Some(bh), Some(cur_tip)) = (
                i.base_head.as_deref(),
                i.current_base_branch_head.as_deref(),
            ) {
            list_upstream_changed_files(&base, bh, cur_tip, 15).await
        } else {
            Vec::new()
        };
        let upstream_drift = if !is_general
            && let Some(ref i) = insp
            && i.behind_commits > 0
        {
            Some(UpstreamBaseDriftReport {
                base_branch: task
                    .worktree
                    .base_branch
                    .clone()
                    .unwrap_or_else(|| "main".to_string()),
                behind_commits: i.behind_commits,
                changed_files: upstream_changed_files.clone(),
                current_base_branch_head: i.current_base_branch_head.clone(),
            })
        } else {
            None
        };
        let workspace = insp.as_ref().map(|i| WorkspaceSignalSummary {
            branch: i.branch.clone(),
            base_branch: task.worktree.base_branch.clone(),
            dirty: Some(i.dirty),
            diff_stats: Some(i.diff_stats),
            changed_files: i.changed_files.clone(),
            code_tree_hash: i.code_tree_hash.clone(),
            behind_commits: Some(i.behind_commits),
            current_base_branch_head: i.current_base_branch_head.clone(),
            upstream_changed_files: Some(upstream_changed_files),
        });
        let external_code_changes = if !is_general
            && session_ctx.can_resume
            && let Some(ref i) = insp
        {
            let report =
                detect_external_code_changes(&code_root, session_ctx.existing_cursor.as_ref(), i)
                    .await;
            report.changed.then_some(report)
        } else {
            None
        };

        let output_language = resolve_configured_output_language(
            project_meta.output_language,
            hub_prefs.output_language,
        );
        let preview_user_text = opts
            .user_text
            .unwrap_or_else(|| "（下一条用户消息占位预览）".to_string());
        let model_spec = resolve_model_spec(
            target.harness.as_str(),
            &target.model,
            &harnesses,
            hub_prefs.observability.as_ref(),
        );
        let mounted_mcp: Vec<MountedMcpServerRef> = effective_mcp
            .servers
            .iter()
            .map(|s| MountedMcpServerRef {
                id: s.id.clone(),
                name: s.name.clone(),
            })
            .collect();
        let built = build_turn_prompt_with_metrics(&TurnPromptInput {
            budget_bytes: Some(prompt_budget_bytes(
                model_spec.context_window,
                &preview_user_text,
            )),
            project_root: &base,
            code_root: &code_root,
            task: &task,
            user_text: &preview_user_text,
            mode: effective_mode,
            workspace_kind: Some(workspace_kind),
            handoff_mode: session_ctx.handoff_mode,
            last_synced_message_id: if session_ctx.can_resume {
                session_ctx
                    .existing_cursor
                    .as_ref()
                    .and_then(|c| c.last_synced_message_id.as_deref())
            } else {
                None
            },
            cursor: if session_ctx.can_resume {
                session_ctx.existing_cursor.as_ref()
            } else {
                None
            },
            cursor_tracks_plan_hash: None,
            workspace: workspace.as_ref(),
            external_code_changes: external_code_changes.as_ref(),
            upstream_drift: upstream_drift.as_ref(),
            mentions: None,
            attachments: None,
            skill_name: None,
            output_language: Some(output_language),
            checks: project_meta.checks.as_ref(),
            mcp_servers: (!mounted_mcp.is_empty()).then_some(&mounted_mcp),
            mcp_signature: (!effective_mcp.signature.is_empty())
                .then_some(effective_mcp.signature.as_str()),
            exclude_message_id: None,
        });

        let handoff_file = task_handoff_path(&base, task_id)?;
        let handoff_markdown = if handoff_file.exists() {
            read_bounded_text(&handoff_file, MAX_HANDOFF_BYTES).unwrap_or_default()
        } else {
            build_living_handoff_markdown(&BuildLivingHandoffInput {
                project_root: &base,
                task: &task,
                workspace: workspace.as_ref(),
                recent_commit_subjects: None,
                recent_commands: None,
            })
        };
        let prompt_bytes = built.prompt.len();
        let prompt_est_tokens = estimate_tokens(&built.prompt);

        let provider_sessions = task
            .provider_sessions
            .iter()
            .map(|(bk, cursor)| ProviderSessionSummary {
                bucket_key: bk.clone(),
                harness: cursor.harness.clone(),
                model: cursor.model.clone(),
                session_id: cursor.session_id.clone(),
                healthy: cursor.healthy,
                last_synced_at: cursor.last_synced_at,
                last_synced_mode: cursor.last_synced_mode,
            })
            .collect();

        Ok(TaskContextPreview {
            task_id: task_id.to_string(),
            mode: effective_mode,
            selected_target: target,
            handoff_mode: session_ctx.handoff_mode,
            handoff_reason: session_ctx.handoff_reason,
            resumed_session_id: if session_ctx.can_resume {
                session_ctx.existing_cursor.map(|c| c.session_id)
            } else {
                None
            },
            code_tree_hash: insp.and_then(|i| i.code_tree_hash),
            prompt_bytes,
            prompt_est_tokens,
            sections: built.sections,
            truncated_sections: built.truncated_sections,
            prompt_text: built.prompt,
            handoff_markdown,
            external_code_changes: external_code_changes.map(Into::into),
            provider_sessions,
        })
    }

    pub async fn recover_orphaned_runs(&self, roots: &[PathBuf]) {
        self.inner.supervisor.recover_orphaned_runs(roots).await;
    }

    pub async fn cancel_task_run(
        &self,
        root: &Path,
        task_id: &str,
        run_id: Option<&str>,
        opts: CancelTaskRunOptions,
    ) -> MangosteenResult<bool> {
        self.inner
            .supervisor
            .cancel_task_run(root, task_id, run_id, opts)
            .await
    }

    pub async fn wait_for_task_settled(&self, root: &Path, task_id: &str, timeout_ms: u64) -> bool {
        self.inner
            .supervisor
            .wait_for_task_settled(root, task_id, timeout_ms, false)
            .await
    }

    pub fn evict_task_workers(&self, root: &Path, task_id: &str, reason: Option<&str>) -> usize {
        self.inner
            .supervisor
            .evict_task_workers(root, task_id, reason)
    }

    pub fn evict_project_workers(&self, root: &Path, reason: Option<&str>) -> usize {
        self.inner.supervisor.evict_project_workers(root, reason)
    }

    pub fn evict_runtime_workers(&self, runtime_identity: &str, reason: Option<&str>) -> usize {
        self.inner
            .supervisor
            .evict_runtime_workers(runtime_identity, reason)
    }

    pub fn evict_all_workers(&self, reason: Option<&str>) -> usize {
        self.inner.supervisor.evict_all_workers(reason)
    }

    pub fn get_worker_pool_stats(&self) -> WorkerPoolStats {
        self.inner.supervisor.get_worker_pool_stats()
    }

    pub async fn shutdown_all(&self) {
        self.inner.harness_catalog.stop();
        if let Some(handle) = self
            .inner
            .sweep_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            handle.abort();
        }
        self.inner.supervisor.shutdown_all();
        self.inner.supervisor.wait_for_worker_shutdown(1500).await;
    }

    pub fn recovery_target(
        &self,
        failed: &AgentRunRecord,
        runs: &[AgentRunRecord],
    ) -> Option<ModelTarget> {
        if failed.rewound == Some(true)
            || (failed.action == AgentAction::Review && failed.review_input.is_none())
        {
            return None;
        }
        let harnesses = self.get_harnesses_snapshot();
        self.eligible_target(&harnesses, failed.action, Some(failed), Some(runs))
    }

    fn eligible_target(
        &self,
        harnesses: &[HarnessInfo],
        action: AgentAction,
        failed: Option<&AgentRunRecord>,
        runs: Option<&[AgentRunRecord]>,
    ) -> Option<ModelTarget> {
        let prefs = (self.inner.get_hub_preferences)();
        let mut allowed_targets = Vec::new();
        for h in harnesses {
            let driver_h = to_driver_harness_info(h);
            for model in &h.models {
                let target = ModelTarget {
                    harness: h.id,
                    model: model.id.clone(),
                    reasoning_effort: None,
                };
                let caps = self
                    .inner
                    .driver_registry
                    .capabilities_for(&DriverResolveContext {
                        target: target.clone(),
                        action,
                        target_harness_info: Some(driver_h.clone()),
                        resumed_session_id: None,
                        extra_dirs: Vec::new(),
                        custom_acp_lookup: Some(self.inner.supervisor.custom_acp_lookup()),
                    });
                let require_native = failed
                    .and_then(|f| f.review_input.as_ref())
                    .is_some_and(|ri| ri.native_read_only);
                if let Some(c) = caps
                    && (!require_native || c.os_sandbox == Some(DriverOsSandboxMode::Native))
                {
                    allowed_targets.push(target);
                }
            }
        }
        let current = failed.and_then(|f| {
            let h = match f.harness.as_str() {
                "codex" => Some(HarnessId::Codex),
                "agy" => Some(HarnessId::Agy),
                "acp" => Some(HarnessId::Acp),
                _ => None,
            }?;
            Some(ModelTarget {
                harness: h,
                model: f.model.clone(),
                reasoning_effort: None,
            })
        });
        let review_lead = if failed.is_some_and(|f| f.action == AgentAction::Review) {
            Some(resolve_conversation_target(
                harnesses,
                runs.unwrap_or(&[]),
                prefs.model_visibility.as_ref(),
            ))
        } else {
            None
        };
        let telemetry = summarize_telemetry(None);
        pick_eligible_target(&PickEligibleTargetInput {
            current: current.as_ref(),
            review_lead: review_lead.as_ref(),
            harnesses,
            model_visibility: prefs.model_visibility.as_ref(),
            allowed_targets: Some(&allowed_targets),
            billing_overrides: prefs
                .observability
                .as_ref()
                .and_then(|o| o.billing_overrides.as_ref()),
            active_cooldowns: Some(&telemetry.active_cooldowns),
            pool_cooldowns: Some(&telemetry.pool_cooldowns),
            now: None,
        })
    }

    pub fn native_review_targets(&self) -> Vec<ModelTarget> {
        let mut targets = Vec::new();
        for h in self.get_harnesses_snapshot() {
            if !h.installed {
                continue;
            }
            let driver_h = to_driver_harness_info(&h);
            for model in &h.models {
                let target = ModelTarget {
                    harness: h.id,
                    model: model.id.clone(),
                    reasoning_effort: None,
                };
                let caps = self
                    .inner
                    .driver_registry
                    .capabilities_for(&DriverResolveContext {
                        target: target.clone(),
                        action: AgentAction::Review,
                        target_harness_info: Some(driver_h.clone()),
                        resumed_session_id: None,
                        extra_dirs: Vec::new(),
                        custom_acp_lookup: Some(self.inner.supervisor.custom_acp_lookup()),
                    });
                if caps.and_then(|c| c.os_sandbox) == Some(DriverOsSandboxMode::Native) {
                    targets.push(target);
                }
            }
        }
        targets
    }

    pub async fn retry_review(
        &self,
        root: &Path,
        task_id: &str,
        body: &Value,
    ) -> MangosteenResult<String> {
        let base = canonical_root(root)?;
        let request = parse_review_retry(body)?;
        let key = serde_json::to_string(&json!([
            base.to_string_lossy(),
            task_id,
            request.receipt.idempotency_key,
            request.receipt.request_hash,
        ]))
        .unwrap_or_default();

        // Coalesce concurrent identical retries cleanly via watch channel.
        let (existing_rx, tx_opt) = {
            let mut map = self
                .inner
                .pending_review_retries
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(rx) = map.get(&key) {
                (Some(rx.clone()), None)
            } else {
                let (tx, rx) = tokio::sync::watch::channel(None);
                map.insert(key.clone(), rx);
                (None, Some(tx))
            }
        };

        if let Some(mut rx) = existing_rx {
            let _ = rx.wait_for(|v| v.is_some()).await;
            if let Some(res) = rx.borrow().clone() {
                return res;
            }
        }

        let res = async {
            let state = read_task_state(&base, task_id)?;
            if state.id != task_id {
                return unavailable_review();
            }
            match resolve_review_retry(&base, &state, &request)? {
                ResolvedReviewRetry::ExistingRun(run_id) => Ok(run_id),
                ResolvedReviewRetry::Launch(options) => {
                    self.with_exclusive_task_lock(
                        &base,
                        task_id,
                        "任务正在运行，请稍后重试",
                        || self.start_run_internal(*options),
                    )
                    .await
                }
            }
        }
        .await;

        {
            let mut map = self
                .inner
                .pending_review_retries
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&key);
        }
        if let Some(tx) = tx_opt {
            let _ = tx.send(Some(res.clone()));
        }
        res
    }

    /// Selects a heterogeneous read-only oracle target different from the task's current lead model.
    pub fn resolve_default_oracle_target(
        &self,
        harnesses: &[HarnessInfo],
        task_runs: &[AgentRunRecord],
    ) -> Option<ModelTarget> {
        let prefs = (self.inner.get_hub_preferences)();
        let lead =
            resolve_conversation_target(harnesses, task_runs, prefs.model_visibility.as_ref());
        let mut allowed_targets = Vec::new();
        for h in harnesses {
            let driver_h = to_driver_harness_info(h);
            for model in &h.models {
                let target = ModelTarget {
                    harness: h.id,
                    model: model.id.clone(),
                    reasoning_effort: None,
                };
                if self
                    .inner
                    .driver_registry
                    .capabilities_for(&DriverResolveContext {
                        target: target.clone(),
                        action: AgentAction::Ask,
                        target_harness_info: Some(driver_h.clone()),
                        resumed_session_id: None,
                        extra_dirs: Vec::new(),
                        custom_acp_lookup: Some(self.inner.supervisor.custom_acp_lookup()),
                    })
                    .is_some()
                {
                    allowed_targets.push(target);
                }
            }
        }

        let telemetry = summarize_telemetry(None);
        let billing_overrides = prefs
            .observability
            .as_ref()
            .and_then(|o| o.billing_overrides.as_ref());

        let different_harness: Vec<ModelTarget> = allowed_targets
            .iter()
            .filter(|t| t.harness != lead.harness)
            .cloned()
            .collect();
        if !different_harness.is_empty()
            && let Some(picked) = pick_eligible_target(&PickEligibleTargetInput {
                current: Some(&lead),
                review_lead: Some(&lead),
                harnesses,
                model_visibility: prefs.model_visibility.as_ref(),
                allowed_targets: Some(&different_harness),
                billing_overrides,
                active_cooldowns: Some(&telemetry.active_cooldowns),
                pool_cooldowns: Some(&telemetry.pool_cooldowns),
                now: None,
            })
        {
            return Some(picked);
        }

        if let Some(picked) = pick_eligible_target(&PickEligibleTargetInput {
            current: Some(&lead),
            review_lead: Some(&lead),
            harnesses,
            model_visibility: prefs.model_visibility.as_ref(),
            allowed_targets: Some(&allowed_targets),
            billing_overrides,
            active_cooldowns: Some(&telemetry.active_cooldowns),
            pool_cooldowns: Some(&telemetry.pool_cooldowns),
            now: None,
        }) {
            return Some(picked);
        }

        if !allowed_targets.is_empty() {
            return pick_eligible_target(&PickEligibleTargetInput {
                current: None,
                review_lead: None,
                harnesses,
                model_visibility: prefs.model_visibility.as_ref(),
                allowed_targets: Some(&allowed_targets),
                billing_overrides,
                active_cooldowns: Some(&telemetry.active_cooldowns),
                pool_cooldowns: Some(&telemetry.pool_cooldowns),
                now: None,
            });
        }
        None
    }

    /// Launches an independent read-only cross-model Oracle consultation (`/ask`).
    pub async fn consult_task(
        &self,
        root: &Path,
        task_id: &str,
        input: ConsultTaskInput,
    ) -> MangosteenResult<ConsultTaskResult> {
        let base = canonical_root(root)?;
        let question = input.question.trim().to_string();
        if question.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "会诊问题不能为空",
            ));
        }
        if question.len() > 32 * 1024 {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "会诊问题过长，请控制在 32KB 以内",
            ));
        }
        let state = read_task_state(&base, task_id)?;
        if state.status == mgs_protocol::TaskStatus::Closed {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidTransition,
                "任务已关闭，请先重新打开后再发起会诊",
            ));
        }
        if self.inner.supervisor.is_exclusive_op_active(&base, task_id)
            || self.inner.supervisor.is_draining(&base, task_id)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                "任务正在执行清理、回退或恢复操作，请稍后再发起会诊",
            ));
        }
        if self.inner.supervisor.has_active_oracle(&base, task_id) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::AlreadyRunning,
                "当前任务已有进行中的会诊，请等待完成或先停止",
            ));
        }

        let harnesses = self.get_harnesses_snapshot();
        let chosen = match input.target {
            Some(t) => {
                let val = serde_json::to_value(&t).unwrap_or(Value::Null);
                validate_model_target(&val, "target")?
            }
            None => self
                .resolve_default_oracle_target(&harnesses, &state.runs)
                .ok_or_else(|| {
                    MangosteenError::new(
                        MangosteenErrorCode::Forbidden,
                        "当前节点没有可用于会诊的模型，请检查模型配置或明确选择会诊模型",
                    )
                })?,
        };
        let target = resolve_target_variant(&chosen, &harnesses);
        let run_id = self
            .start_run_internal(StartRunOptions {
                root: base,
                task_id: task_id.to_string(),
                action: AgentAction::Ask,
                dispatch_reason: mgs_protocol::RunDispatchReason::SlashAsk,
                user_text: question.clone(),
                consultation_question: Some(question),
                automation: input.automation,
                mode: None,
                attachments: input.attachments,
                mentions: input.mentions,
                skill_name: None,
                runner_override: Some(target.clone()),
                user_message_id: None,
                retry: None,
                force_fresh_handoff: true,
                force_native_compact: false,
                retried_transient_handshake: false,
                parent_run_id: None,
                summarize_token: None,
                summary_signal: None,
                consume_queued_turn_id: None,
            })
            .await?;

        Ok(ConsultTaskResult { run_id, target })
    }

    pub async fn dispatch_task_turn(
        &self,
        root: &Path,
        task_id: &str,
        input: DispatchTurnInput,
    ) -> MangosteenResult<DispatchTurnResult> {
        self.inner
            .turns
            .get()
            .expect("turns initialized")
            .dispatch_task_turn(root, task_id, input)
            .await
    }

    async fn try_native_compact(
        &self,
        base: &Path,
        task_id: &str,
        opts: NativeCompactRequest,
    ) -> MangosteenResult<NativeCompactOutcome> {
        if !opts.rest.trim().is_empty() {
            return Ok(NativeCompactOutcome {
                handled: false,
                kind: None,
                run_id: None,
            });
        }
        let harnesses = self.get_harnesses_snapshot();
        let task = read_task_state(base, task_id)?;
        let prefs = (self.inner.get_hub_preferences)();
        let requested_target = match opts.runner_override {
            Some(ref r) => {
                let val = serde_json::to_value(r).unwrap_or(Value::Null);
                validate_model_target(&val, "runnerOverride")?
            }
            None => {
                resolve_conversation_target(&harnesses, &task.runs, prefs.model_visibility.as_ref())
            }
        };
        let target = resolve_target_variant(&requested_target, &harnesses);
        if target_block_reason(&target, &harnesses, prefs.model_visibility.as_ref(), true).is_some()
        {
            return Ok(NativeCompactOutcome {
                handled: false,
                kind: None,
                run_id: None,
            });
        }
        let meta = read_project_meta(base)?;
        let code_root = resolve_task_code_root(
            base,
            &task.worktree,
            Some(task_id),
            ResolveTaskCodeRootOptions::default(),
        )?;
        let mcp = resolve_effective_mcp_servers(
            (!is_general_workspace_meta(Some(&meta))).then_some(base),
            None,
        );
        let att_dir = task_attachments_dir(base, task_id)?;
        let extra_dirs = vec![att_dir.to_string_lossy().to_string()];
        let reuse_key = self.inner.supervisor.execution_key(&ExecutionKeyInput {
            root: base,
            task_id,
            code_root: &code_root,
            extra_dirs: &extra_dirs,
            mcp_signature: &mcp.signature,
            target: &target,
            target_harness_info: harnesses.iter().find(|h| h.id == target.harness),
            action: AgentAction::Turn,
            workspace_kind: Some(resolve_workspace_kind(Some(&meta))),
        });
        let session_ctx = self.inner.sessions.resolve_session(ResolveSessionInput {
            task: &task,
            action: AgentAction::Turn,
            target: &target,
            harnesses: &harnesses,
            force_fresh_handoff: false,
            reuse_key: reuse_key.as_deref(),
            warm_switch_from_reuse_key: None,
        });
        let Some(ref rk) = reuse_key else {
            return Ok(NativeCompactOutcome {
                handled: false,
                kind: None,
                run_id: None,
            });
        };
        let Some(ref existing_cursor) = session_ctx.existing_cursor else {
            return Ok(NativeCompactOutcome {
                handled: false,
                kind: None,
                run_id: None,
            });
        };
        if !session_ctx.can_resume
            || existing_cursor.session_id.is_empty()
            || existing_cursor.last_synced_mode != Some(TaskInteractionMode::Auto)
        {
            return Ok(NativeCompactOutcome {
                handled: false,
                kind: None,
                run_id: None,
            });
        }

        if target.harness == HarnessId::Codex {
            let res = self
                .inner
                .supervisor
                .compact_codex_thread(CompactCodexThreadOptions {
                    root: base.to_path_buf(),
                    task_id: task_id.to_string(),
                    thread_id: existing_cursor.session_id.clone(),
                    cwd: Some(code_root.to_string_lossy().to_string()),
                    reuse_key: rk.clone(),
                    timeout_ms: None,
                })
                .await;
            if !res.ok {
                return Ok(NativeCompactOutcome {
                    handled: false,
                    kind: None,
                    run_id: None,
                });
            }
            let appended = append_task_message(
                base,
                task_id,
                AppendTaskMessageInput::new(
                    TaskMessageRole::System,
                    "已完成 Codex 原生上下文压缩（保留当前原生会话与热进程）。",
                ),
                None,
            )
            .await?;
            let mut updated_cursor = existing_cursor.clone();
            updated_cursor.last_synced_at = now_ms();
            record_native_compaction_cursor(base, task_id, &session_ctx.bucket_key, updated_cursor)
                .await?;
            if let Ok(handoff_path) = task_handoff_path(base, task_id) {
                let insp = inspect_task_worktree(
                    base,
                    task_id,
                    InspectTaskWorktreeOptions {
                        sync_index: false,
                        ..Default::default()
                    },
                )
                .await
                .ok();
                let ws = insp.map(|i| WorkspaceSignalSummary {
                    branch: i.branch,
                    base_branch: appended.state.worktree.base_branch.clone(),
                    dirty: Some(i.dirty),
                    diff_stats: Some(i.diff_stats),
                    changed_files: i.changed_files,
                    code_tree_hash: i.code_tree_hash,
                    behind_commits: None,
                    current_base_branch_head: None,
                    upstream_changed_files: None,
                });
                let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
                    project_root: base,
                    task: &appended.state,
                    workspace: ws.as_ref(),
                    recent_commit_subjects: None,
                    recent_commands: None,
                });
                let _ = atomic_write_file(&handoff_path, &md, AtomicWriteOptions::non_durable());
            }
            return Ok(NativeCompactOutcome {
                handled: true,
                kind: Some(DispatchTurnKind::Compacted),
                run_id: None,
            });
        }

        if is_protocol_only_harness(target.harness) {
            let runtime_id = resolve_runtime_identity(target.harness.as_str(), &target.model);
            if !self
                .inner
                .harness_catalog
                .supports_native_compact(&runtime_id, target.harness)
            {
                return Ok(NativeCompactOutcome {
                    handled: false,
                    kind: None,
                    run_id: None,
                });
            }
            let run_id = self
                .start_run_internal(StartRunOptions {
                    root: base.to_path_buf(),
                    task_id: task_id.to_string(),
                    action: AgentAction::Turn,
                    dispatch_reason: mgs_protocol::RunDispatchReason::User,
                    user_text: "/compact".to_string(),
                    consultation_question: None,
                    automation: false,
                    mode: Some(TaskInteractionMode::Auto),
                    attachments: None,
                    mentions: None,
                    skill_name: None,
                    runner_override: Some(target),
                    user_message_id: Some(opts.user_message_id),
                    retry: None,
                    force_fresh_handoff: false,
                    force_native_compact: true,
                    retried_transient_handshake: false,
                    parent_run_id: None,
                    summarize_token: None,
                    summary_signal: None,
                    consume_queued_turn_id: opts.consume_queued_turn_id,
                })
                .await?;
            return Ok(NativeCompactOutcome {
                handled: true,
                kind: Some(DispatchTurnKind::Dispatched),
                run_id: Some(run_id),
            });
        }

        Ok(NativeCompactOutcome {
            handled: false,
            kind: None,
            run_id: None,
        })
    }

    /// Explicitly resumes draining persisted `queuedTurns` for an idle task.
    pub async fn resume_queued_turns(&self, root: &Path, task_id: &str) {
        self.inner
            .turns
            .get()
            .expect("turns initialized")
            .drain_next_queued_turn(root, task_id)
            .await;
    }

    pub async fn summarize_delivery(
        &self,
        root: &Path,
        task_id: &str,
        opts: SummarizeDeliveryOptions,
    ) -> MangosteenResult<DeliverySuggestResponse> {
        self.inner
            .delivery_summarizer
            .get()
            .expect("delivery_summarizer initialized")
            .summarize_delivery(root, task_id, opts)
            .await
    }

    async fn start_run_internal(&self, opts: StartRunOptions) -> MangosteenResult<String> {
        let mut cleanup = StartCleanup::default();

        let res = self.start_run_internal_core(&opts, &mut cleanup).await;
        if res.is_err()
            && let (Some(base), Some(run_id)) = (&cleanup.base, &cleanup.run_id)
            && (cleanup.captured_review_ref.is_some()
                || cleanup.review_manifest_path.is_some()
                || cleanup.context_path.is_some())
        {
            let persisted = read_task_state(base, &opts.task_id)
                .map(|s| s.runs.iter().any(|r| r.id == *run_id))
                .unwrap_or(false);
            if !persisted {
                if let Some(ref ref_name) = cleanup.captured_review_ref {
                    delete_worktree_snapshot_ref(base, ref_name);
                }
                if let Some(ref manifest) = cleanup.review_manifest_path {
                    let _ = fs::remove_file(manifest);
                }
                if let Some(ref ctx_p) = cleanup.context_path {
                    let _ = fs::remove_file(ctx_p);
                }
            }
        }
        res
    }

    async fn start_run_internal_core(
        &self,
        opts: &StartRunOptions,
        cleanup: &mut StartCleanup,
    ) -> MangosteenResult<String> {
        let base = canonical_root(&opts.root)?;
        cleanup.set_base(base.clone());
        let harnesses = self.get_harnesses_snapshot();
        let project_meta = read_project_meta(&base)?;
        let workspace_kind = resolve_workspace_kind(Some(&project_meta));
        let is_general = is_general_workspace_meta(Some(&project_meta));
        if is_general && matches!(opts.action, AgentAction::Review | AgentAction::Summarize) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "通用会话未绑定代码仓库，不支持代码审查或交付总结",
            ));
        }

        let prior = read_task_state(&base, &opts.task_id)?;
        if opts.action == AgentAction::Review
            && (opts.dispatch_reason != mgs_protocol::RunDispatchReason::SlashReview
                || !prior.messages.iter().any(|m| {
                    opts.user_message_id.as_deref() == Some(m.id.as_str())
                        && m.role == TaskMessageRole::User
                        && m.slash_command == Some(SlashCommandKind::Review)
                }))
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Forbidden,
                "尚无通过隔离验证的自动审查后端",
            ));
        }

        if let Some(ref r) = opts.runner_override {
            let val = serde_json::to_value(r).unwrap_or(Value::Null);
            validate_model_target(&val, "runnerOverride")?;
        }
        let initial = opts.runner_override.is_none()
            && !prior.runs.iter().any(|r| {
                r.rewound != Some(true) && matches!(r.action, AgentAction::Turn | AgentAction::Plan)
            });

        let requested = match &opts.runner_override {
            Some(r) => r.clone(),
            None if initial => self
                .eligible_target(&harnesses, opts.action, None, None)
                .ok_or_else(|| {
                    MangosteenError::new(
                        MangosteenErrorCode::Forbidden,
                        "当前节点没有可用的订阅或免费模型，请检查模型连接、冷却状态或明确选择计费模型",
                    )
                })?,
            None => resolve_conversation_target(
                &harnesses,
                &prior.runs,
                (self.inner.get_hub_preferences)().model_visibility.as_ref(),
            ),
        };
        let target = resolve_target_variant(&requested, &harnesses);
        let target_harness_info = harnesses.iter().find(|h| h.id == target.harness).cloned();
        let require_native_retry = opts
            .retry
            .as_ref()
            .is_some_and(|r| r.input.native_read_only);
        let has_target_info = target_harness_info.is_some();
        let is_retry = opts.retry.is_some();
        let action = opts.action;

        let check_target_core = {
            let inner = Arc::clone(&self.inner);
            let target_c = target.clone();
            Arc::new(move || -> MangosteenResult<()> {
                let catalog = inner.harness_catalog.snapshot();
                let prefs = (inner.get_hub_preferences)();
                let strict_catalog = initial
                    || is_retry
                    || action == AgentAction::Review
                    || action == AgentAction::Ask
                    || has_target_info;
                if let Some(blocked) = target_block_reason(
                    &target_c,
                    &catalog,
                    prefs.model_visibility.as_ref(),
                    strict_catalog,
                ) {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Forbidden,
                        blocked,
                    ));
                }
                let info = catalog.iter().find(|h| h.id == target_c.harness);
                let caps = inner
                    .driver_registry
                    .capabilities_for(&DriverResolveContext {
                        target: target_c.clone(),
                        action,
                        target_harness_info: info.map(to_driver_harness_info),
                        resumed_session_id: None,
                        extra_dirs: Vec::new(),
                        custom_acp_lookup: Some(inner.supervisor.custom_acp_lookup()),
                    });
                let Some(caps) = caps else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Forbidden,
                        "目标模型不支持当前操作所需的隔离权限",
                    ));
                };
                if require_native_retry && caps.os_sandbox != Some(DriverOsSandboxMode::Native) {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Forbidden,
                        "目标模型不支持当前操作所需的隔离权限",
                    ));
                }
                if initial {
                    let is_free_hint = info
                        .and_then(|h| h.models.iter().find(|m| m.id == target_c.model))
                        .and_then(|m| m.is_free);
                    let billing = resolve_quota_pool(
                        target_c.harness.as_str(),
                        &target_c.model,
                        ResolveQuotaPoolOptions {
                            billing_overrides: prefs
                                .observability
                                .as_ref()
                                .and_then(|o| o.billing_overrides.as_ref()),
                            is_free_hint,
                            detected_billing_mode: info.and_then(|h| h.billing_mode),
                        },
                    );
                    if billing.billing_mode == RunBillingMode::Api {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Forbidden,
                            "费用未确认，请明确选择要使用的模型",
                        ));
                    }
                    let now = now_ms();
                    let telemetry = summarize_telemetry(Some(now));
                    let model_cooling = telemetry.active_cooldowns.iter().any(|c| {
                        c.harness == target_c.harness.as_str()
                            && c.model == target_c.model
                            && c.until > now
                    });
                    let pool_cooling = telemetry
                        .pool_cooldowns
                        .get(&billing.quota_pool)
                        .is_some_and(|&u| u > now);
                    if model_cooling || pool_cooling {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Forbidden,
                            "目标模型正在限流或额度冷却中，请稍后重试或切换其他模型",
                        ));
                    }
                }
                Ok(())
            })
        };
        check_target_core()?;

        // Retries require the existing checkout. Never remount or run setup on a retry.
        let mounted = if opts.retry.is_some() {
            None
        } else {
            Some(
                ensure_task_worktree_mounted(
                    &base,
                    &opts.task_id,
                    EnsureTaskWorktreeMountedOptions {
                        active_task_ids: Some(self.get_active_task_ids_for_root(&base)),
                        skip_setup: matches!(
                            opts.action,
                            AgentAction::Review | AgentAction::Ask | AgentAction::Summarize
                        ),
                        setup_timeout_ms: None,
                        hub_dir: None,
                    },
                )
                .await?,
            )
        };

        if opts
            .summary_signal
            .as_ref()
            .is_some_and(tokio_util::sync::CancellationToken::is_cancelled)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "运行超时",
            ));
        }

        let persisted = read_task_state(&base, &opts.task_id)?;
        let mut task = persisted.clone();
        task.messages
            .retain(|m| m.delegation.is_none() && m.consultation.is_none());

        let code_root = match mounted {
            Some(m) => m.code_root,
            None => resolve_task_code_root(
                &base,
                &task.worktree,
                Some(&opts.task_id),
                ResolveTaskCodeRootOptions::default(),
            )?,
        };

        if let Some(ref retry) = opts.retry {
            let canonical_worktree = if task.worktree.enabled
                && let Some(ref wt_path) = task.worktree.path
                && Path::new(wt_path).exists()
            {
                canonical_root(Path::new(wt_path)).ok()
            } else {
                None
            };
            if task.revision != retry.revision
                || canonical_worktree.is_none()
                || code_root == base
                || Some(&code_root) != canonical_worktree.as_ref()
            {
                return unavailable_review();
            }
        }

        let run_id = make_run_id();
        cleanup.set_run_id(run_id.clone());
        self.inner
            .delivery_summarizer
            .get()
            .expect("delivery_summarizer initialized")
            .track_summary_run(opts.summarize_token.as_deref(), &run_id);

        let runs_dir = task_runs_dir(&base, &opts.task_id)?;
        fs::create_dir_all(&runs_dir).map_err(|e| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建运行目录失败：{e}"),
            )
        })?;
        let log_path = runs_dir.join(format!("{run_id}.log"));
        let trace_path = runs_dir.join(format!("{run_id}.events.jsonl"));
        let context_path = runs_dir.join(format!("{run_id}.context.json"));

        let hub_prefs = (self.inner.get_hub_preferences)();
        let output_language = resolve_configured_output_language(
            project_meta.output_language,
            hub_prefs.output_language,
        );
        let model_spec = resolve_model_spec(
            target.harness.as_str(),
            &target.model,
            &harnesses,
            hub_prefs.observability.as_ref(),
        );
        let budget_bytes = prompt_budget_bytes(model_spec.context_window, &opts.user_text);
        let is_conversational_action = matches!(
            opts.action,
            AgentAction::Turn | AgentAction::Plan | AgentAction::Heal
        );

        let att_dir = task_attachments_dir(&base, &opts.task_id)?;
        let _ = fs::create_dir_all(&att_dir);
        let extra_dirs = if opts.action != AgentAction::Review
            && (opts.action != AgentAction::Ask
                || opts.attachments.as_ref().is_some_and(|a| !a.is_empty()))
            && att_dir.exists()
        {
            vec![att_dir.to_string_lossy().to_string()]
        } else {
            Vec::new()
        };

        let current_tools = || {
            if is_conversational_action {
                resolve_effective_mcp_servers((!is_general).then_some(base.as_path()), None)
            } else {
                crate::mcp_config::ResolvedMcpServersResult {
                    servers: Vec::new(),
                    skipped: Vec::new(),
                    signature: String::new(),
                }
            }
        };
        let effective_mcp = current_tools();

        let reuse_key = if matches!(opts.action, AgentAction::Review | AgentAction::Ask) {
            None
        } else {
            self.inner.supervisor.execution_key(&ExecutionKeyInput {
                root: &base,
                task_id: &opts.task_id,
                code_root: &code_root,
                extra_dirs: &extra_dirs,
                mcp_signature: &effective_mcp.signature,
                target: &target,
                target_harness_info: target_harness_info.as_ref(),
                action: opts.action,
                workspace_kind: Some(workspace_kind),
            })
        };
        let warm_switch_from_reuse_key =
            if matches!(opts.action, AgentAction::Review | AgentAction::Ask) {
                None
            } else {
                self.inner
                    .supervisor
                    .resolve_warm_plan_switch_reuse_key(&ExecutionKeyInput {
                        root: &base,
                        task_id: &opts.task_id,
                        code_root: &code_root,
                        extra_dirs: &extra_dirs,
                        mcp_signature: &effective_mcp.signature,
                        target: &target,
                        target_harness_info: target_harness_info.as_ref(),
                        action: opts.action,
                        workspace_kind: Some(workspace_kind),
                    })
            };

        let session_ctx = self.inner.sessions.resolve_session(ResolveSessionInput {
            task: &task,
            action: opts.action,
            target: &target,
            harnesses: &harnesses,
            force_fresh_handoff: opts.force_fresh_handoff,
            reuse_key: reuse_key.as_deref(),
            warm_switch_from_reuse_key: warm_switch_from_reuse_key.as_deref(),
        });

        if opts.force_native_compact && !session_ctx.can_resume {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                "压缩前会话环境已变化，请重试 /compact",
            ));
        }

        let prompt: String;
        let mut developer_instructions: Option<String> = None;
        let mut prompt_without_role_prefix: Option<String> = None;
        let prompt_sections;
        let truncated_sections;
        let mut fallback_fresh_prompt: Option<crate::drivers::types::FallbackPromptBuilder> = None;
        let mut native_slash_prompt: Option<NativeSlashPromptPayload> = None;
        let mut fallback_native_slash_prompt: Option<
            crate::drivers::types::FallbackNativeSlashBuilder,
        > = None;
        let mut review_prepared = None;
        let code_tree_before: Option<String>;
        let head_before: Option<String>;
        let mut base_branch_head_before: Option<String> = None;
        let mut git_sync_before = None;
        let mut workspace_before: Option<WorkspaceSignalSummary> = None;

        if opts.action == AgentAction::Summarize {
            let diff_res =
                get_task_diff(&base, &opts.task_id, GetTaskDiffOptions::default()).await?;
            code_tree_before = diff_res.observation.fingerprint.clone();
            head_before =
                (!diff_res.observation.head.is_empty()).then(|| diff_res.observation.head.clone());
            let recent_commit_subjects = list_recent_commit_subjects(
                &code_root,
                diff_res.base_branch.as_deref().unwrap_or("HEAD"),
                20,
            )
            .await
            .unwrap_or_default();
            let mut task_with_review = task.clone();
            let cur_base_tip = diff_res
                .current_base_branch_head
                .as_ref()
                .and_then(|opt| opt.as_deref());
            task_with_review.latest_review = select_review(
                &task,
                code_tree_before.as_deref(),
                cur_base_tip,
                Some(diff_res.base_head.as_deref()),
            )
            .cloned();
            let changed_files: Vec<String> = diff_res
                .observation
                .files
                .iter()
                .map(|f| f.path.clone())
                .collect();
            let built = build_delivery_summary_prompt_with_metrics(&DeliverySummaryPromptInput {
                budget_bytes: None,
                project_root: &base,
                code_root: &code_root,
                task: &task_with_review,
                diff_text: &diff_res.observation.diff,
                changed_files: &changed_files,
                changed_file_details: Some(&diff_res.observation.files),
                diff_stats: Some(diff_res.diff_stats),
                baseline_head: diff_res.observation.baseline_head.as_deref(),
                code_tree_hash: code_tree_before.as_deref(),
                recent_commit_subjects: Some(&recent_commit_subjects),
                output_language: Some(output_language),
            });
            prompt = built.prompt;
            prompt_sections = built.sections;
            truncated_sections = built.truncated_sections;
        } else if opts.action == AgentAction::Ask {
            let insp = if is_general {
                None
            } else {
                inspect_task_worktree(
                    &base,
                    &opts.task_id,
                    InspectTaskWorktreeOptions {
                        sync_index: false,
                        ..Default::default()
                    },
                )
                .await
                .ok()
            };
            code_tree_before = insp.as_ref().and_then(|i| i.code_tree_hash.clone());
            head_before = insp.as_ref().and_then(|i| i.head.clone());
            base_branch_head_before = insp
                .as_ref()
                .and_then(|i| i.current_base_branch_head.clone());
            workspace_before = insp.as_ref().map(|i| WorkspaceSignalSummary {
                branch: i.branch.clone(),
                base_branch: task.worktree.base_branch.clone(),
                dirty: Some(i.dirty),
                diff_stats: Some(i.diff_stats),
                changed_files: i.changed_files.clone(),
                code_tree_hash: i.code_tree_hash.clone(),
                behind_commits: Some(i.behind_commits),
                current_base_branch_head: i.current_base_branch_head.clone(),
                upstream_changed_files: None,
            });
            let question = opts
                .consultation_question
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or(&opts.user_text);
            let built = build_oracle_prompt_with_metrics(&OraclePromptInput {
                budget_bytes: Some(budget_bytes),
                project_root: &base,
                code_root: &code_root,
                task: &task,
                question,
                workspace_kind: Some(workspace_kind),
                workspace: workspace_before.as_ref(),
                changed_files: insp.as_ref().and_then(|i| i.changed_files.as_deref()),
                changed_file_details: None,
                diff_stats: insp.as_ref().map(|i| i.diff_stats),
                baseline_head: insp.as_ref().and_then(|i| i.base_head.as_deref()),
                mentions: opts.mentions.as_deref(),
                attachments: opts.attachments.as_deref(),
                output_language: Some(output_language),
            });
            prompt = built.prompt;
            prompt_sections = built.sections;
            truncated_sections = built.truncated_sections;
        } else if opts.action == AgentAction::Review {
            let msg_id = opts.user_message_id.as_deref().unwrap_or("");
            let rev = prepare_review(
                &base,
                &code_root,
                &task,
                &run_id,
                msg_id,
                &PrepareReviewOptions {
                    budget_bytes: Some(budget_bytes),
                    output_language: Some(output_language),
                    user_focus: Some(opts.user_text.clone()),
                    pinned_copy: None,
                },
                opts.retry.as_ref().map(|r| &r.input),
            )
            .await?;
            if (rev.mode == ReviewMode::Direct || opts.retry.is_none())
                && let Ok(ref_name) = review_ref_name(&opts.task_id, &run_id)
            {
                cleanup.set_review_ref(ref_name);
            }
            if rev.mode == ReviewMode::Pinned && opts.retry.is_none() {
                cleanup.set_review_manifest(runs_dir.join(format!("{run_id}.review.json")));
            }
            code_tree_before = Some(rev.input.code_tree_hash.clone());
            head_before = Some(rev.commit.clone());
            base_branch_head_before = Some(rev.input.base_branch_head.clone());
            prompt = rev.prompt.prompt.clone();
            prompt_sections = rev.prompt.sections.clone();
            truncated_sections = rev.prompt.truncated_sections.clone();
            review_prepared = Some(rev);
        } else {
            let (insp, sync_baseline) = if is_general {
                (None, None)
            } else {
                let insp_fut = inspect_task_worktree(
                    &base,
                    &opts.task_id,
                    InspectTaskWorktreeOptions {
                        sync_index: false,
                        ..Default::default()
                    },
                );
                let sync_fut = async {
                    if opts.action == AgentAction::Turn {
                        capture_git_sync_baseline(&code_root).await.ok().flatten()
                    } else {
                        None
                    }
                };
                let (insp_res, sync_res) = tokio::join!(insp_fut, sync_fut);
                (Some(insp_res?), sync_res)
            };
            code_tree_before = insp.as_ref().and_then(|i| i.code_tree_hash.clone());
            head_before = insp.as_ref().and_then(|i| i.head.clone());
            base_branch_head_before = insp
                .as_ref()
                .and_then(|i| i.current_base_branch_head.clone());
            git_sync_before = sync_baseline;

            let (upstream_changed_files, external_code_changes) = tokio::join!(
                async {
                    if !is_general
                        && let Some(ref i) = insp
                        && i.behind_commits > 0
                        && let (Some(bh), Some(cur_tip)) = (
                            i.base_head.as_deref(),
                            i.current_base_branch_head.as_deref(),
                        )
                    {
                        list_upstream_changed_files(&base, bh, cur_tip, 15).await
                    } else {
                        Vec::new()
                    }
                },
                async {
                    if !is_general
                        && session_ctx.can_resume
                        && let Some(ref i) = insp
                    {
                        let r = detect_external_code_changes(
                            &code_root,
                            session_ctx.existing_cursor.as_ref(),
                            i,
                        )
                        .await;
                        r.changed.then_some(r)
                    } else {
                        None
                    }
                }
            );

            let upstream_drift = if !is_general
                && let Some(ref i) = insp
                && i.behind_commits > 0
            {
                Some(UpstreamBaseDriftReport {
                    base_branch: task
                        .worktree
                        .base_branch
                        .clone()
                        .unwrap_or_else(|| "main".to_string()),
                    behind_commits: i.behind_commits,
                    changed_files: upstream_changed_files.clone(),
                    current_base_branch_head: i.current_base_branch_head.clone(),
                })
            } else {
                None
            };
            workspace_before = insp.as_ref().map(|i| WorkspaceSignalSummary {
                branch: i.branch.clone(),
                base_branch: task.worktree.base_branch.clone(),
                dirty: Some(i.dirty),
                diff_stats: Some(i.diff_stats),
                changed_files: i.changed_files.clone(),
                code_tree_hash: i.code_tree_hash.clone(),
                behind_commits: Some(i.behind_commits),
                current_base_branch_head: i.current_base_branch_head.clone(),
                upstream_changed_files: Some(upstream_changed_files),
            });

            let effective_mode = if opts.action == AgentAction::Plan {
                TaskInteractionMode::Plan
            } else {
                TaskInteractionMode::Auto
            };
            let mounted_mcp: Vec<MountedMcpServerRef> = effective_mcp
                .servers
                .iter()
                .map(|s| MountedMcpServerRef {
                    id: s.id.clone(),
                    name: s.name.clone(),
                })
                .collect();
            let built_turn = build_turn_prompt_with_metrics(&TurnPromptInput {
                budget_bytes: Some(budget_bytes),
                project_root: &base,
                code_root: &code_root,
                task: &task,
                user_text: &opts.user_text,
                mode: effective_mode,
                workspace_kind: Some(workspace_kind),
                handoff_mode: session_ctx.handoff_mode,
                last_synced_message_id: if session_ctx.can_resume {
                    session_ctx
                        .existing_cursor
                        .as_ref()
                        .and_then(|c| c.last_synced_message_id.as_deref())
                } else {
                    None
                },
                cursor: if session_ctx.can_resume {
                    session_ctx.existing_cursor.as_ref()
                } else {
                    None
                },
                cursor_tracks_plan_hash: None,
                workspace: workspace_before.as_ref(),
                external_code_changes: external_code_changes.as_ref(),
                upstream_drift: upstream_drift.as_ref(),
                mentions: opts.mentions.as_deref(),
                attachments: opts.attachments.as_deref(),
                skill_name: opts.skill_name.as_deref(),
                output_language: Some(output_language),
                checks: project_meta.checks.as_ref(),
                mcp_servers: (!mounted_mcp.is_empty()).then_some(&mounted_mcp),
                mcp_signature: (!effective_mcp.signature.is_empty())
                    .then_some(effective_mcp.signature.as_str()),
                exclude_message_id: opts.user_message_id.as_deref(),
            });

            prompt = built_turn.prompt;
            developer_instructions = built_turn.role_prefix;
            prompt_without_role_prefix = built_turn.prompt_without_role_prefix;
            prompt_sections = built_turn.sections;
            truncated_sections = built_turn.truncated_sections;

            if opts.force_native_compact && is_protocol_only_harness(target.harness) {
                native_slash_prompt = Some(NativeSlashPromptPayload {
                    command: "compact".to_string(),
                    raw_user_text: "/compact".to_string(),
                    context_prefix: String::new(),
                    is_no_arg_command: Some(true),
                    require_existing_session: Some(true),
                });
            } else if opts.action == AgentAction::Turn && is_protocol_only_harness(target.harness) {
                let runtime_id = resolve_runtime_identity(target.harness.as_str(), &target.model);
                let runtime_cmds = self
                    .inner
                    .harness_catalog
                    .get_slash_commands_for_runtime(&runtime_id, target.harness);
                if let Some(matched) =
                    match_native_harness_slash_command(&opts.user_text, runtime_cmds.as_deref())
                {
                    native_slash_prompt = Some(NativeSlashPromptPayload {
                        command: matched.command.clone(),
                        raw_user_text: matched.raw_user_text.clone(),
                        context_prefix: built_turn.context_prefix,
                        is_no_arg_command: Some(matched.is_no_arg_command),
                        require_existing_session: None,
                    });
                    if session_ctx.can_resume {
                        let base_f = base.clone();
                        let code_root_f = code_root.clone();
                        let task_f = task.clone();
                        let user_text_f = opts.user_text.clone();
                        let ws_f = workspace_before.clone();
                        let mentions_f = opts.mentions.clone();
                        let atts_f = opts.attachments.clone();
                        let skill_f = opts.skill_name.clone();
                        let checks_f = project_meta.checks.clone();
                        let mcp_f = mounted_mcp.clone();
                        let mcp_sig_f = effective_mcp.signature.clone();
                        let exclude_f = opts.user_message_id.clone();
                        let matched_cmd = matched.command;
                        let matched_raw = matched.raw_user_text;
                        let matched_no_arg = matched.is_no_arg_command;
                        fallback_native_slash_prompt = Some(Arc::new(move || {
                            let built = build_turn_prompt_with_metrics(&TurnPromptInput {
                                budget_bytes: Some(budget_bytes),
                                project_root: &base_f,
                                code_root: &code_root_f,
                                task: &task_f,
                                user_text: &user_text_f,
                                mode: effective_mode,
                                workspace_kind: Some(workspace_kind),
                                handoff_mode: RunHandoffMode::FreshHandoff,
                                last_synced_message_id: None,
                                cursor: None,
                                cursor_tracks_plan_hash: None,
                                workspace: ws_f.as_ref(),
                                external_code_changes: None,
                                upstream_drift: None,
                                mentions: mentions_f.as_deref(),
                                attachments: atts_f.as_deref(),
                                skill_name: skill_f.as_deref(),
                                output_language: Some(output_language),
                                checks: checks_f.as_ref(),
                                mcp_servers: (!mcp_f.is_empty()).then_some(&mcp_f),
                                mcp_signature: (!mcp_sig_f.is_empty())
                                    .then_some(mcp_sig_f.as_str()),
                                exclude_message_id: exclude_f.as_deref(),
                            });
                            NativeSlashPromptPayload {
                                command: matched_cmd.clone(),
                                raw_user_text: matched_raw.clone(),
                                context_prefix: built.context_prefix,
                                is_no_arg_command: Some(matched_no_arg),
                                require_existing_session: None,
                            }
                        }));
                    }
                }
            }

            if session_ctx.can_resume {
                let base_f = base.clone();
                let code_root_f = code_root.clone();
                let task_f = task.clone();
                let user_text_f = opts.user_text.clone();
                let ws_f = workspace_before.clone();
                let mentions_f = opts.mentions.clone();
                let atts_f = opts.attachments.clone();
                let skill_f = opts.skill_name.clone();
                let checks_f = project_meta.checks.clone();
                let mcp_f = mounted_mcp;
                let mcp_sig_f = effective_mcp.signature.clone();
                let exclude_f = opts.user_message_id.clone();
                fallback_fresh_prompt = Some(Arc::new(move || {
                    build_turn_prompt_with_metrics(&TurnPromptInput {
                        budget_bytes: Some(budget_bytes),
                        project_root: &base_f,
                        code_root: &code_root_f,
                        task: &task_f,
                        user_text: &user_text_f,
                        mode: effective_mode,
                        workspace_kind: Some(workspace_kind),
                        handoff_mode: RunHandoffMode::FreshHandoff,
                        last_synced_message_id: None,
                        cursor: None,
                        cursor_tracks_plan_hash: None,
                        workspace: ws_f.as_ref(),
                        external_code_changes: None,
                        upstream_drift: None,
                        mentions: mentions_f.as_deref(),
                        attachments: atts_f.as_deref(),
                        skill_name: skill_f.as_deref(),
                        output_language: Some(output_language),
                        checks: checks_f.as_ref(),
                        mcp_servers: (!mcp_f.is_empty()).then_some(&mcp_f),
                        mcp_signature: (!mcp_sig_f.is_empty()).then_some(mcp_sig_f.as_str()),
                        exclude_message_id: exclude_f.as_deref(),
                    })
                    .prompt
                }));
            }
        }

        if opts
            .summary_signal
            .as_ref()
            .is_some_and(tokio_util::sync::CancellationToken::is_cancelled)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "运行超时",
            ));
        }

        let handoff_file = task_handoff_path(&base, &opts.task_id)?;
        let handoff_markdown = if handoff_file.exists() {
            read_bounded_text(&handoff_file, MAX_HANDOFF_BYTES).unwrap_or_default()
        } else {
            String::new()
        };
        let prompt_bytes = prompt.len() as u64;
        let prompt_est_tokens = estimate_tokens(&prompt) as u64;

        let effort_snap = target
            .reasoning_effort
            .map(|e| format!("{e:?}").to_ascii_lowercase());
        let ctx_snapshot = RunContextSnapshot {
            schema_version: 1,
            run_id: run_id.clone(),
            task_id: opts.task_id.clone(),
            action: opts.action,
            captured_at: now_ms(),
            handoff_mode: session_ctx.handoff_mode,
            handoff_reason: Some(session_ctx.handoff_reason.clone()),
            worker_mode: None,
            protocol_setup_ms: None,
            parent_run_id: opts.parent_run_id.clone(),
            resumed_session_id: if session_ctx.can_resume {
                session_ctx
                    .existing_cursor
                    .as_ref()
                    .map(|c| c.session_id.clone())
            } else {
                None
            },
            dispatch_reason: opts.dispatch_reason,
            selected_target: RunTargetSnapshot {
                harness: target.harness.as_str().to_string(),
                model: target.model.clone(),
                reasoning_effort: effort_snap.clone(),
            },
            route_candidates: vec![RunRouteCandidate {
                harness: target.harness.as_str().to_string(),
                model: target.model.clone(),
                reasoning_effort: effort_snap,
                skipped_reason: None,
            }],
            code_tree_hash_before: code_tree_before.clone(),
            handoff_total_bytes: prompt_bytes,
            handoff_budget_bytes: if opts.action == AgentAction::Summarize {
                64 * 1024
            } else {
                budget_bytes as u64
            },
            handoff_est_tokens: prompt_est_tokens,
            prompt_bytes,
            prompt_est_tokens,
            sections: prompt_sections,
            truncated_sections,
            handoff_markdown,
            prompt_text: prompt.clone(),
        };
        atomic_write_json(
            &context_path,
            &ctx_snapshot,
            AtomicWriteOptions::non_durable(),
        )?;
        cleanup.set_context_path(context_path.clone());

        let is_free_hint = target_harness_info
            .as_ref()
            .and_then(|h| h.models.iter().find(|m| m.id == target.model))
            .and_then(|m| m.is_free);
        let quota_info = resolve_quota_pool(
            target.harness.as_str(),
            &target.model,
            ResolveQuotaPoolOptions {
                billing_overrides: hub_prefs
                    .observability
                    .as_ref()
                    .and_then(|o| o.billing_overrides.as_ref()),
                is_free_hint,
                detected_billing_mode: target_harness_info.as_ref().and_then(|h| h.billing_mode),
            },
        );
        let started_at = now_ms();

        let resolve_input_attachments = |metas: &[AttachmentMeta]| -> Vec<DriverInputAttachment> {
            let mut resolved = Vec::new();
            let mut seen = HashSet::new();
            for att in metas {
                if !seen.insert(att.id.as_str()) {
                    continue;
                }
                if let Ok(fname) = attachment_file_name(att) {
                    let abs_path = att_dir.join(fname);
                    if abs_path.exists() {
                        resolved.push(DriverInputAttachment {
                            id: att.id.clone(),
                            name: att.name.clone(),
                            mime_type: att.mime_type.clone(),
                            path: abs_path.to_string_lossy().to_string(),
                        });
                    }
                }
            }
            resolved
        };

        let fresh_input_metas: Vec<AttachmentMeta> = if is_conversational_action {
            let mut list = opts.attachments.clone().unwrap_or_default();
            let inherited: Vec<AttachmentMeta> = task
                .attachments
                .iter()
                .filter(|a| a.source != Some(mgs_protocol::AttachmentSource::Assistant))
                .cloned()
                .collect();
            let start = inherited.len().saturating_sub(6);
            list.extend(inherited.into_iter().skip(start));
            list
        } else {
            Vec::new()
        };

        let input_attachments = if is_conversational_action {
            if session_ctx.handoff_mode == RunHandoffMode::NativeResume {
                resolve_input_attachments(opts.attachments.as_deref().unwrap_or(&[]))
            } else {
                resolve_input_attachments(&fresh_input_metas)
            }
        } else if opts.action == AgentAction::Ask
            && opts.attachments.as_ref().is_some_and(|a| !a.is_empty())
        {
            resolve_input_attachments(opts.attachments.as_deref().unwrap_or(&[]))
        } else {
            Vec::new()
        };

        let fallback_input_attachments = if is_conversational_action
            && session_ctx.handoff_mode == RunHandoffMode::NativeResume
            && fallback_fresh_prompt.is_some()
        {
            resolve_input_attachments(&fresh_input_metas)
        } else {
            Vec::new()
        };

        let pre_run_image_snapshot = if is_conversational_action {
            Some(snapshot_trusted_run_images(
                target.harness,
                &code_root,
                is_general,
                if session_ctx.can_resume {
                    session_ctx
                        .existing_cursor
                        .as_ref()
                        .map(|c| c.session_id.as_str())
                } else {
                    None
                },
                None,
            ))
        } else {
            None
        };

        let tracked_check_commands = if !is_general {
            project_meta
                .checks
                .as_ref()
                .map(|c| c.commands.clone())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mcp_skipped_warnings: Vec<String> = effective_mcp
            .skipped
            .iter()
            .map(|item| format!("MCP「{}」({}) 未启用：{}", item.name, item.id, item.reason))
            .collect();

        // Build live re-validation closure checked right before launch/spawn.
        let check_target_with_boundary = {
            let check_core = Arc::clone(&check_target_core);
            let inner = Arc::clone(&self.inner);
            let base_c = base.clone();
            let task_id_c = opts.task_id.clone();
            let code_root_c = code_root.clone();
            let extra_dirs_c = extra_dirs.clone();
            let target_c = target.clone();
            let reuse_key_c = reuse_key.clone();
            Arc::new(move || -> MangosteenResult<()> {
                check_core()?;
                let cur_mcp_sig = if is_conversational_action {
                    resolve_effective_mcp_servers((!is_general).then_some(base_c.as_path()), None)
                        .signature
                } else {
                    String::new()
                };
                let cur_info = inner
                    .harness_catalog
                    .snapshot()
                    .into_iter()
                    .find(|h| h.id == target_c.harness);
                let cur_boundary = if matches!(action, AgentAction::Review | AgentAction::Ask) {
                    None
                } else {
                    inner.supervisor.execution_key(&ExecutionKeyInput {
                        root: &base_c,
                        task_id: &task_id_c,
                        code_root: &code_root_c,
                        extra_dirs: &extra_dirs_c,
                        mcp_signature: &cur_mcp_sig,
                        target: &target_c,
                        target_harness_info: cur_info.as_ref(),
                        action,
                        workspace_kind: Some(workspace_kind),
                    })
                };
                if cur_boundary != reuse_key_c {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Conflict,
                        "启动前工作区、运行时或工具已变化，请重新发送",
                    ));
                }
                Ok(())
            })
        };

        let has_wt_or_review = task.worktree.enabled || review_prepared.is_some();
        let collect_session_title = matches!(opts.action, AgentAction::Turn | AgentAction::Plan)
            && is_task_auto_title_eligible(&task.title, task.title_source);

        let launched = self
            .inner
            .supervisor
            .launch_run(LaunchRunInput {
                check_target: check_target_with_boundary,
                reuse_key: reuse_key.clone(),
                warm_switch_from_reuse_key,
                warm_switch_resume: session_ctx.warm_switch_resume,
                review: review_prepared,
                retry: opts.retry.clone(),
                base: base.clone(),
                task_id: opts.task_id.clone(),
                code_root: code_root.clone(),
                workspace_kind: Some(workspace_kind),
                run_id: run_id.clone(),
                action: opts.action,
                dispatch_reason: opts.dispatch_reason,
                consultation_question: opts.consultation_question.clone(),
                target: target.clone(),
                target_harness_info,
                harnesses,
                prompt,
                developer_instructions,
                prompt_without_role_prefix,
                fallback_fresh_prompt,
                native_slash_prompt,
                fallback_native_slash_prompt,
                input_attachments,
                fallback_input_attachments,
                extra_dirs,
                mcp_servers: effective_mcp.servers,
                mcp_signature: (!effective_mcp.signature.is_empty())
                    .then(|| effective_mcp.signature.clone()),
                mcp_skipped_warnings,
                can_resume: session_ctx.can_resume,
                existing_cursor: session_ctx.existing_cursor.clone(),
                handoff_mode: session_ctx.handoff_mode,
                parent_run_id: opts.parent_run_id.clone(),
                summary_signal: opts.summary_signal.clone(),
                consume_queued_turn_id: opts.consume_queued_turn_id.clone(),
                trace_path,
                started_at,
                quota_pool: quota_info.quota_pool.clone(),
                billing_mode: quota_info.billing_mode,
                model_spec: model_spec.clone(),
                worktree_path: has_wt_or_review
                    .then(|| task.worktree.path.clone())
                    .flatten(),
                worktree_branch: has_wt_or_review
                    .then(|| task.worktree.branch.clone())
                    .flatten(),
                worktree_base_branch: has_wt_or_review
                    .then(|| task.worktree.base_branch.clone())
                    .flatten(),
                worktree_base_ref: has_wt_or_review
                    .then(|| task.worktree.base_ref.clone())
                    .flatten(),
                worktree_base_head: has_wt_or_review
                    .then(|| task.worktree.base_head.clone())
                    .flatten(),
                tracked_check_commands,
                collect_session_title,
            })
            .await?;

        let dispatch_seq = launched.dispatch_seq;
        let commit_start_fut = launched.take_commit_start_metadata();

        self.inner
            .pipeline
            .get()
            .expect("pipeline initialized")
            .attach(AttachCompletionInput {
                base,
                code_root,
                opts: opts.clone(),
                task,
                project_meta,
                target,
                log_path,
                context_path: Some(context_path),
                dispatch_seq,
                bucket_key: session_ctx.bucket_key,
                matched_bucket_key: session_ctx.matched_bucket_key,
                existing_cursor: session_ctx.existing_cursor,
                can_resume: session_ctx.can_resume,
                handoff_mode: session_ctx.handoff_mode,
                code_tree_before,
                head_before,
                base_branch_head_before,
                git_sync_before,
                workspace_before,
                pre_run_image_snapshot,
                quota_pool: quota_info.quota_pool,
                billing_mode: quota_info.billing_mode,
                model_spec,
                output_language: Some(output_language),
                mcp_signature: (!effective_mcp.signature.is_empty())
                    .then_some(effective_mcp.signature),
                reuse_key,
                launched,
            });

        commit_start_fut.await;
        Ok(run_id)
    }
}

#[derive(Default)]
struct StartCleanup {
    base: Option<PathBuf>,
    run_id: Option<String>,
    captured_review_ref: Option<String>,
    review_manifest_path: Option<PathBuf>,
    context_path: Option<PathBuf>,
}

impl StartCleanup {
    fn set_base(&mut self, base: PathBuf) {
        self.base = Some(base);
    }
    fn set_run_id(&mut self, run_id: String) {
        self.run_id = Some(run_id);
    }
    fn set_review_ref(&mut self, ref_name: String) {
        self.captured_review_ref = Some(ref_name);
    }
    fn set_review_manifest(&mut self, path: PathBuf) {
        self.review_manifest_path = Some(path);
    }
    fn set_context_path(&mut self, path: PathBuf) {
        self.context_path = Some(path);
    }
}

// ============================================================================
// Concrete Wave 2 Bridges: Handoff, Promote, and Automations Ask
// ============================================================================

fn parse_dispatch_mode(raw: &str) -> Option<DispatchMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "send" => Some(DispatchMode::Send),
        "steer" => Some(DispatchMode::Steer),
        "queue" => Some(DispatchMode::Queue),
        _ => None,
    }
}

impl HandoffExecutorBridge for HubExecutor {
    fn dispatch_task_turn<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        input: HandoffDispatchTurnInput,
    ) -> BoxHandoffFuture<'a, MangosteenResult<Value>> {
        Box::pin(async move {
            let res = HubExecutor::dispatch_task_turn(
                self,
                root,
                task_id,
                DispatchTurnInput {
                    text: input.text,
                    mode: Some(input.mode),
                    runner_override: input.runner_override,
                    dispatch: parse_dispatch_mode(&input.dispatch),
                    ..Default::default()
                },
            )
            .await?;
            serde_json::to_value(res).map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("序列化轮次分发结果失败：{e}"),
                )
            })
        })
    }

    fn get_runtime_signals_for_root(&self, root: &Path) -> HashMap<String, RuntimeTaskSignals> {
        HubExecutor::get_runtime_signals_for_root(self, root)
    }

    fn is_task_busy(&self, root: &Path, task_id: &str) -> bool {
        HubExecutor::is_task_busy(self, root, task_id, false)
    }

    fn supports_exclusive_task_lock(&self) -> bool {
        true
    }

    fn with_exclusive_task_lock<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        busy_message: &'a str,
        op: BoxExclusiveTaskOp,
    ) -> BoxHandoffFuture<'a, MangosteenResult<()>> {
        Box::pin(async move {
            HubExecutor::with_exclusive_task_lock(self, root, task_id, busy_message, op).await
        })
    }
}

impl PromoteExecutorBridge for HubExecutor {
    fn dispatch_task_turn<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        input: PromoteDispatchTurnInput,
    ) -> BoxPromoteFuture<'a, MangosteenResult<Value>> {
        Box::pin(async move {
            let res = HubExecutor::dispatch_task_turn(
                self,
                root,
                task_id,
                DispatchTurnInput {
                    text: input.text,
                    mode: Some(input.mode),
                    runner_override: input.runner_override,
                    dispatch: parse_dispatch_mode(&input.dispatch),
                    ..Default::default()
                },
            )
            .await?;
            serde_json::to_value(res).map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("序列化轮次分发结果失败：{e}"),
                )
            })
        })
    }

    fn get_runtime_signals_for_root(&self, root: &Path) -> HashMap<String, RuntimeTaskSignals> {
        HubExecutor::get_runtime_signals_for_root(self, root)
    }

    fn is_task_busy(&self, root: &Path, task_id: &str) -> bool {
        HubExecutor::is_task_busy(self, root, task_id, false)
    }

    fn supports_exclusive_task_lock(&self) -> bool {
        true
    }

    fn with_exclusive_task_lock<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        busy_message: &'a str,
        op: BoxPromoteExclusiveOp,
    ) -> BoxPromoteFuture<'a, MangosteenResult<()>> {
        Box::pin(async move {
            HubExecutor::with_exclusive_task_lock(self, root, task_id, busy_message, op).await
        })
    }
}

impl AutomationAskExecutor for HubExecutor {
    fn consult_task<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        question: &'a str,
        automation: bool,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<String>> + Send + 'a>> {
        Box::pin(async move {
            let res = HubExecutor::consult_task(
                self,
                root,
                task_id,
                ConsultTaskInput {
                    question: question.to_string(),
                    automation,
                    target: None,
                    mentions: None,
                    attachments: None,
                },
            )
            .await?;
            Ok(res.run_id)
        })
    }

    fn is_run_active(&self, run_id: &str) -> bool {
        HubExecutor::is_run_active(self, run_id)
    }

    fn subscribe_events(&self) -> broadcast::Receiver<AutomationConsultEvent> {
        self.inner.automation_events.subscribe()
    }

    fn cancel_task_run<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        run_id: &'a str,
        exact: bool,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send + 'a>> {
        Box::pin(async move {
            let _ = HubExecutor::cancel_task_run(
                self,
                root,
                task_id,
                Some(run_id),
                CancelTaskRunOptions {
                    exact,
                    ..Default::default()
                },
            )
            .await?;
            Ok(())
        })
    }
}
