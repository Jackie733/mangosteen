//! Post-run settlement pipeline: non-intrusive snapshot checkpointing, trace/log flush,
//! cooldown tracking, review persistence bound to pre-run snapshot, provider session cursor
//! commit, living handoff refresh, passive check claiming, memory eviction, and queued turn draining.
//!
//! Mirrors `src/hub/executor/post_run_pipeline.ts`.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use mgs_core::elicitation::normalize_persisted_questions;
use mgs_core::engine::{
    AppendTaskMessageInput, CaptureTaskRunCheckpointOptions, ClaimVerifiedTaskChecksOptions,
    InspectTaskWorktreeOptions, ReviewObservation, UpdateTaskMetaOptions, UpdateTaskMetaPatch,
    append_task_message, capture_task_run_checkpoint, claim_verified_task_checks,
    inspect_task_worktree, is_general_workspace_meta, read_task_plan_markdown, read_task_state,
    task_dir, task_handoff_path, update_task_meta, upsert_task_run, write_task_plan_markdown,
};
use mgs_core::fs::{AtomicWriteOptions, atomic_write_file, atomic_write_json, read_json_strict};
use mgs_core::review_evidence::review_keys;
use mgs_core::review_report::format_review_report_markdown;
use mgs_core::task_engine::UpsertTaskRunOptions;
use mgs_core::validate::sanitize_output;
use mgs_git::{GitSyncBaseline, is_pure_git_sync_after_turn};
use mgs_protocol::{
    AgentAction, AgentRunRecord, MAX_RUN_LOG_BYTES, MangosteenResult, ModelTarget, OutputLanguage,
    ProjectMetadata, ProviderSessionCursor, ReviewEvidence, ReviewEvidenceCoverage, ReviewVerdict,
    RunBillingMode, RunContextSnapshot, RunFailureCategory, RunHandoffMode, RunStatus,
    RunTerminalStatus, RunUsageSource, TaskMessageRole, TaskState,
};
use regex::Regex;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::context_brief::{
    BuildLivingHandoffInput, CompactedFileOpsDelta, WorkspaceSignalSummary,
    build_living_handoff_markdown, compute_plan_hash, extract_trace_file_ops,
    merge_compacted_file_ops,
};
use crate::drivers::types::RunDriverId;
use crate::elicitation_broker::ElicitationBroker;
use crate::media_ingest::{IngestRunMediaInput, PreRunImageSnapshot, collect_and_ingest_run_media};
use crate::pricing::{ResolvedModelPriceSpec, compute_run_cost};
use crate::prompt::{
    ParseConsultationInput, ParseReviewReportInput, build_message_timeline_blocks,
    parse_consultation_from_reply, parse_review_report_from_reply, summarize_trace_steps,
};
use crate::routing::{RateLimitOrQuotaKind, classify_rate_limit_or_quota_error, recovery_hint};
use crate::telemetry::{ModelRunOutcomeInput, record_model_run_outcome};
use crate::trace_collector::FinalizeRunInput;

use super::review_workspace::{ReviewMode, prune_superseded_review_artifacts};
use super::run_supervisor::{LaunchedRunContext, RunSupervisor};
use super::session_coordinator::{CommitCursorOnSuccessInput, SessionCoordinator};
use super::types::{
    ExecutorEventEmitter, PipelinePhaseName, StartRunOptions, SummaryCompletion, make_task_key,
    now_ms,
};

const DEFAULT_ACP_HANDSHAKE_RETRY_MS: u64 = 1500;

static TRANSIENT_ACP_HANDSHAKE_ERROR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)无法加载可用模型目录|exited unexpectedly|econnreset|etimedout|econnrefused|enotfound|fetch failed|socket|network|proxy|tls|timed?\s*out|50[234]|temporar",
    )
    .expect("valid transient acp handshake regex")
});

static HEADING_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^#{1,3}\s+\S+").expect("valid heading regex"));

static STEP_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^(?:\d+\.\s+|-\s+\S+)").expect("valid step line regex"));

static QUESTION_TAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[?？]\s*$").expect("valid question tail regex"));

pub fn should_persist_plan_reply(reply: &str, has_existing_plan: bool) -> bool {
    let trimmed = reply.trim();
    if trimmed.chars().count() < 60 {
        return false;
    }
    let headings = HEADING_LINE_RE.find_iter(trimmed).count();
    let step_lines = STEP_LINE_RE.find_iter(trimmed).count();
    let ends_with_question = QUESTION_TAIL_RE.is_match(trimmed);
    let len = trimmed.chars().count();

    if has_existing_plan {
        let has_strong_structure = headings >= 2 || (headings >= 1 && step_lines >= 3);
        if !has_strong_structure {
            return false;
        }
        if headings < 2 && (len < 160 || ends_with_question) {
            return false;
        }
        return true;
    }
    if headings >= 1 {
        return !(headings == 1 && step_lines == 0 && len < 160 && ends_with_question);
    }
    step_lines >= 3 && len >= 80 && !ends_with_question
}

fn resolve_acp_handshake_retry_delay_ms() -> u64 {
    if let Ok(raw) = std::env::var("MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS") {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && let Ok(parsed) = trimmed.parse::<f64>()
            && parsed.is_finite()
            && parsed >= 0.0
        {
            return (parsed.floor() as u64).min(10_000);
        }
    }
    DEFAULT_ACP_HANDSHAKE_RETRY_MS
}

pub struct TransientAcpHandshakeCheck<'a> {
    pub driver_id: RunDriverId,
    pub handshake_failed: Option<bool>,
    pub cancelled: bool,
    pub timed_out: bool,
    pub rate_limited: bool,
    pub spawn_error_msg: Option<&'a str>,
    pub exit_code: Option<i32>,
    pub code_changed: bool,
    pub retried_transient_handshake: bool,
    pub action: AgentAction,
    pub error_summary: Option<&'a str>,
}

pub fn is_transient_acp_handshake_failure(input: &TransientAcpHandshakeCheck<'_>) -> bool {
    if input.driver_id != RunDriverId::Acp || input.handshake_failed != Some(true) {
        return false;
    }
    if input.cancelled
        || input.timed_out
        || input.rate_limited
        || input.spawn_error_msg.is_some()
        || input.code_changed
        || input.retried_transient_handshake
        || input.action == AgentAction::Summarize
        || input.exit_code == Some(127)
    {
        return false;
    }
    input
        .error_summary
        .is_some_and(|msg| TRANSIENT_ACP_HANDSHAKE_ERROR_RE.is_match(msg))
}

async fn wait_abortable(ms: u64, token: &CancellationToken) -> bool {
    if token.is_cancelled() {
        return false;
    }
    if ms == 0 {
        return true;
    }
    tokio::select! {
        _ = token.cancelled() => false,
        _ = tokio::time::sleep(Duration::from_millis(ms)) => true,
    }
}

pub type StartRunFn = Arc<
    dyn Fn(StartRunOptions) -> Pin<Box<dyn Future<Output = MangosteenResult<String>> + Send>>
        + Send
        + Sync,
>;
pub type DrainNextQueuedTurnFn =
    Arc<dyn Fn(PathBuf, String) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;
pub type ResolveSummaryWaiterFn = Arc<dyn Fn(Option<&str>, SummaryCompletion) + Send + Sync>;
pub type FallbackDeterministicCompactFn = Arc<
    dyn Fn(PathBuf, String) -> Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub struct PostRunPipelineDeps {
    pub supervisor: RunSupervisor,
    pub sessions: SessionCoordinator,
    pub elicitation_broker: ElicitationBroker,
    pub emit: ExecutorEventEmitter,
    pub start_run: StartRunFn,
    pub drain_next_queued_turn: DrainNextQueuedTurnFn,
    pub resolve_summary_waiter: ResolveSummaryWaiterFn,
    pub fallback_deterministic_compact: Option<FallbackDeterministicCompactFn>,
}

pub struct AttachCompletionInput {
    pub base: PathBuf,
    pub code_root: PathBuf,
    pub opts: StartRunOptions,
    pub task: TaskState,
    pub project_meta: ProjectMetadata,
    pub target: ModelTarget,
    pub log_path: PathBuf,
    pub context_path: Option<PathBuf>,
    pub dispatch_seq: u64,
    pub bucket_key: String,
    pub matched_bucket_key: Option<String>,
    pub existing_cursor: Option<ProviderSessionCursor>,
    pub can_resume: bool,
    pub handoff_mode: RunHandoffMode,
    pub code_tree_before: Option<String>,
    pub head_before: Option<String>,
    pub base_branch_head_before: Option<String>,
    pub git_sync_before: Option<GitSyncBaseline>,
    pub workspace_before: Option<WorkspaceSignalSummary>,
    pub pre_run_image_snapshot: Option<PreRunImageSnapshot>,
    pub quota_pool: String,
    pub billing_mode: RunBillingMode,
    pub model_spec: ResolvedModelPriceSpec,
    pub output_language: Option<OutputLanguage>,
    pub mcp_signature: Option<String>,
    pub reuse_key: Option<String>,
    pub launched: LaunchedRunContext,
}

#[derive(Clone)]
pub struct PostRunPipeline {
    deps: PostRunPipelineDeps,
}

impl PostRunPipeline {
    pub fn new(deps: PostRunPipelineDeps) -> Self {
        Self { deps }
    }

    pub fn attach(&self, input: AttachCompletionInput) {
        let deps = self.deps.clone();
        tokio::spawn(async move {
            Self::run_settlement(deps, input).await;
        });
    }

    async fn run_settlement(deps: PostRunPipelineDeps, input: AttachCompletionInput) {
        let AttachCompletionInput {
            base,
            code_root,
            opts,
            task,
            project_meta,
            target,
            log_path,
            context_path,
            dispatch_seq,
            bucket_key,
            matched_bucket_key,
            existing_cursor,
            can_resume,
            handoff_mode,
            code_tree_before,
            head_before,
            base_branch_head_before,
            git_sync_before,
            workspace_before,
            pre_run_image_snapshot,
            quota_pool,
            billing_mode,
            model_spec,
            output_language,
            mcp_signature,
            reuse_key,
            mut launched,
        } = input;

        let plan_hash_before = if opts.action == AgentAction::Plan {
            compute_plan_hash(
                read_task_plan_markdown(&base, &opts.task_id)
                    .ok()
                    .flatten()
                    .as_deref(),
            )
        } else {
            None
        };

        let run_id = launched.run_id.clone();
        let handle = Arc::clone(&launched.handle);
        let started_at = handle
            .lock()
            .map(|g| g.started_at)
            .unwrap_or_else(|_| now_ms());
        let session_control = launched.session_control.clone();
        let Some(session_done) = launched.take_session_done() else {
            return;
        };

        let driver_result = session_done.await;

        launched.watchdog_handle.abort();
        session_control.flush().await;
        deps.elicitation_broker.clear_run(&run_id);

        let mut worker_released = false;
        let mut release_worker_once = |healthy: bool, reason: &str| {
            if !worker_released {
                worker_released = true;
                deps.supervisor
                    .release_worker_for_run(&run_id, healthy, Some(reason));
            }
        };

        let mut lock_released = false;
        let mut release_lock_once = || {
            if !lock_released {
                lock_released = true;
                if let Ok(mut g) = handle.lock()
                    && let Some(mut lease) = g.lock_lease.take()
                {
                    lease.release();
                }
            }
        };

        let task_still_exists = || {
            task_dir(&base, &opts.task_id)
                .map(|p| p.exists())
                .unwrap_or(false)
        };

        let task_key = make_task_key(&base, &opts.task_id);
        let is_ask = opts.action == AgentAction::Ask;
        if !is_ask {
            deps.supervisor.add_pipeline_busy(&task_key, &run_id);
        }

        let release_run_busy_state = || {
            deps.supervisor.evict_run(&run_id, Some(&task_key));
            deps.supervisor.remove_pipeline_busy(&task_key, &run_id);
            deps.supervisor
                .clear_pipeline_phase(&base, &opts.task_id, &run_id);
        };

        let mut settled_update_emitted = false;
        let mut persisted_final_run = false;
        let mut persisted_final_record: Option<AgentRunRecord> = None;
        let mut settled_post_run =
            opts.action == AgentAction::Summarize || opts.action == AgentAction::Ask;

        let settlement_res: MangosteenResult<()> = async {
            if !is_ask {
                deps.supervisor.clear_active_task_run(&task_key, &run_id);
            }

            let outputs = launched.read_runtime_outputs();
            let ended_at = now_ms();
            let duration_ms = (ended_at - started_at).max(0) as u64;
            let exit_code = driver_result.exit_code;
            let timeout_detail = launched.get_timeout_detail();
            let hibernation = launched.get_hibernation_state();
            let timed_out = timeout_detail.timed_out;

            let (handle_cancelled, handle_skip_worktree, raw_log_snapshot, handle_code_root) = {
                let g = handle.lock().unwrap_or_else(|e| e.into_inner());
                (
                    g.cancelled,
                    g.skip_post_run_worktree,
                    g.raw_log.clone(),
                    PathBuf::from(&g.code_root),
                )
            };

            let effective_handoff_mode =
                if can_resume && driver_result.resumed == Some(false) {
                    RunHandoffMode::FreshHandoff
                } else {
                    handoff_mode
                };

            if !task_still_exists() {
                release_lock_once();
                release_worker_once(false, "task_deleted");
                let status = if handle_cancelled {
                    RunStatus::Cancelled
                } else {
                    RunStatus::Failed
                };
                if let Ok(mut g) = handle.lock() {
                    g.status = status;
                    g.ended_at = Some(ended_at);
                    g.exit_code = exit_code;
                    g.duration_ms = duration_ms;
                }
                if opts.action == AgentAction::Summarize {
                    (deps.resolve_summary_waiter)(
                        opts.summarize_token.as_deref(),
                        SummaryCompletion {
                            succeeded: false,
                            reply_text: String::new(),
                            timed_out: false,
                            reason: Some("任务已删除".to_string()),
                        },
                    );
                }
                release_run_busy_state();
                let mut end_run = launched.initial_run_record.clone();
                end_run.handoff_mode = Some(effective_handoff_mode);
                end_run.status = status;
                end_run.ended_at = Some(ended_at);
                end_run.exit_code = exit_code;
                end_run.duration_ms = duration_ms;
                end_run.error_summary = Some(
                    if handle_cancelled {
                        "已手动停止"
                    } else {
                        "任务已删除"
                    }
                    .to_string(),
                );
                (deps.emit)(json!({
                    "type": "run.ended",
                    "automation": opts.automation,
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                    "run": end_run,
                }));
                settled_update_emitted = true;
                return Ok(());
            }

            let rate_limit_input = match driver_result.error_message.as_deref() {
                Some(err_msg) if !err_msg.is_empty() => format!("{raw_log_snapshot}\n{err_msg}"),
                _ => raw_log_snapshot.clone(),
            };
            let rate_limit_kind = if !handle_cancelled && !hibernation.hibernated {
                classify_rate_limit_or_quota_error(&rate_limit_input, exit_code)
            } else {
                None
            };
            let rate_limited = rate_limit_kind.is_some();

            // Check if code changed & create automatic non-intrusive snapshot checkpoint
            // while still holding the run's code-root write lease.
            let is_general = is_general_workspace_meta(Some(&project_meta));
            let is_turn_or_heal = matches!(opts.action, AgentAction::Turn | AgentAction::Heal);
            let is_coding_run = !is_general && is_turn_or_heal;
            let mut code_changed = false;
            let mut pure_git_sync = false;
            let mut wip_commit_hash: Option<String> = None;
            let mut after_code_tree_hash = code_tree_before.clone();
            let mut after_head = head_before.clone();
            let mut after_snapshot_commit = head_before.clone();
            let mut after_workspace = workspace_before.clone();
            let mut review_post_observation: Option<ReviewObservation> = None;

            let base_succeeded = !handle_cancelled
                && !hibernation.hibernated
                && !timed_out
                && outputs.spawn_error_msg.is_none()
                && exit_code == Some(0)
                && !rate_limited;

            let parent_lease_id = handle
                .lock()
                .ok()
                .and_then(|g| g.lock_lease.as_ref().map(|l| l.id.clone()));

            // Hold lock through WIP / review observation, then release unconditionally.
            {
                if base_succeeded && is_coding_run {
                    deps.supervisor.set_pipeline_phase(
                        &base,
                        &opts.task_id,
                        &run_id,
                        PipelinePhaseName::Wip,
                        None,
                    );
                }
                if opts.action == AgentAction::Review
                    && base_succeeded
                    && !handle_skip_worktree
                    && task_still_exists()
                    && let Ok(insp) = inspect_task_worktree(
                        &base,
                        &opts.task_id,
                        InspectTaskWorktreeOptions {
                            fresh: true,
                            ..Default::default()
                        },
                    )
                    .await
                {
                    review_post_observation = Some(ReviewObservation {
                        code_tree_hash: insp.code_tree_hash,
                        base_head: insp.base_head,
                        current_base_branch_head: insp.current_base_branch_head,
                    });
                }
                if is_coding_run
                    && !handle_skip_worktree
                    && task_still_exists()
                    && let Ok(insp) = inspect_task_worktree(
                        &base,
                        &opts.task_id,
                        InspectTaskWorktreeOptions {
                            sync_index: true,
                            fresh: true,
                        },
                    )
                    .await
                {
                    after_code_tree_hash = insp.code_tree_hash.clone();
                    after_head = insp.head.clone();
                    after_snapshot_commit = insp.head.clone();
                    after_workspace = Some(WorkspaceSignalSummary {
                        branch: insp.branch.clone(),
                        base_branch: task.worktree.base_branch.clone(),
                        dirty: Some(insp.dirty),
                        diff_stats: Some(insp.diff_stats),
                        changed_files: insp.changed_files.clone(),
                        code_tree_hash: insp.code_tree_hash.clone(),
                        behind_commits: Some(insp.behind_commits),
                        current_base_branch_head: insp.current_base_branch_head.clone(),
                        upstream_changed_files: None,
                    });
                    code_changed = after_code_tree_hash.is_some()
                        && after_code_tree_hash != code_tree_before;
                    if base_succeeded
                        && opts.action == AgentAction::Turn
                        && code_changed
                        && let (Some(sync_before), Some(cur_head)) = (&git_sync_before, &after_head)
                        && after_head != head_before
                    {
                        let target_dir = if !insp.code_root.is_empty() {
                            PathBuf::from(&insp.code_root)
                        } else {
                            code_root.clone()
                        };
                        pure_git_sync = is_pure_git_sync_after_turn(
                            &target_dir,
                            Some(sync_before),
                            Some(cur_head.as_str()),
                        )
                        .await
                        .unwrap_or(false);
                    }
                    if (code_changed || insp.dirty)
                        && task_still_exists()
                        && let Ok(run_snap) = capture_task_run_checkpoint(
                            &base,
                            &opts.task_id,
                            &run_id,
                            CaptureTaskRunCheckpointOptions { parent_lease_id },
                        )
                        .await
                        && run_snap.captured
                        && let Some(commit_oid) = run_snap.commit_oid
                    {
                        after_snapshot_commit = Some(commit_oid.clone());
                        if code_changed {
                            wip_commit_hash = Some(commit_oid);
                        }
                    }
                }
                release_lock_once();
            }

            if !task_still_exists() {
                release_worker_once(false, "task_deleted");
                let status = if handle_cancelled {
                    RunStatus::Cancelled
                } else {
                    RunStatus::Failed
                };
                if let Ok(mut g) = handle.lock() {
                    g.status = status;
                    g.ended_at = Some(ended_at);
                    g.exit_code = exit_code;
                    g.duration_ms = duration_ms;
                }
                if opts.action == AgentAction::Summarize {
                    (deps.resolve_summary_waiter)(
                        opts.summarize_token.as_deref(),
                        SummaryCompletion {
                            succeeded: false,
                            reply_text: String::new(),
                            timed_out: false,
                            reason: Some("任务已删除".to_string()),
                        },
                    );
                }
                release_run_busy_state();
                let mut end_run = launched.initial_run_record.clone();
                end_run.handoff_mode = Some(effective_handoff_mode);
                end_run.status = status;
                end_run.ended_at = Some(ended_at);
                end_run.exit_code = exit_code;
                end_run.duration_ms = duration_ms;
                end_run.error_summary = Some(
                    if handle_cancelled {
                        "已手动停止"
                    } else {
                        "任务已删除"
                    }
                    .to_string(),
                );
                (deps.emit)(json!({
                    "type": "run.ended",
                    "automation": opts.automation,
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                    "run": end_run,
                }));
                settled_update_emitted = true;
                return Ok(());
            }

            let should_notify_ready = code_changed && !pure_git_sync;

            // Degraded empty-completion guard (excludes Plan runs which may legitimately write plan.md only).
            let raw_reply_text = {
                let joined = outputs.reply_parts.join("\n\n");
                let trimmed = joined.trim();
                if !trimmed.is_empty() {
                    trimmed.to_string()
                } else {
                    session_control.read_reply_tail().await.trim().to_string()
                }
            };
            let pre_metrics = launched
                .trace_collector
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .snapshot_metrics(Some(ended_at));
            let pre_usage = outputs.authoritative_usage.as_ref().or(pre_metrics.usage.as_ref());
            let pre_peak_ctx = pre_metrics
                .peak_context_tokens
                .or_else(|| pre_usage.map(|u| u.input_tokens))
                .unwrap_or(0);
            let pre_ctx_win = pre_metrics.context_window.or(model_spec.context_window);
            let degraded_empty_reply = base_succeeded
                && is_turn_or_heal
                && !opts.force_native_compact
                && !code_changed
                && raw_reply_text.is_empty()
                && outputs.captured_media.is_empty()
                && pre_metrics.tool_calls_count.unwrap_or(0) == 0
                && (pre_usage.is_some_and(|u| {
                    u.output_tokens <= 8 && (u.input_tokens > 0 || pre_peak_ctx > 0)
                }) || pre_ctx_win.is_some_and(|w| (pre_peak_ctx as f64) >= (w as f64) * 0.85));

            let succeeded = base_succeeded && !degraded_empty_reply;
            let status = if handle_cancelled || hibernation.hibernated {
                RunStatus::Cancelled
            } else if succeeded {
                RunStatus::Succeeded
            } else {
                RunStatus::Failed
            };

            // Release warm worker BEFORE queued turn draining so the next turn can reuse it cleanly.
            release_worker_once(
                succeeded && driver_result.reusable != Some(false),
                if succeeded {
                    "turn_completed"
                } else if hibernation.hibernated {
                    "hibernated"
                } else if handle_cancelled {
                    "cancelled"
                } else {
                    "run_failed"
                },
            );

            if let Some(ref ctx_path) = context_path
                && let Ok(mut snap) =
                    read_json_strict::<RunContextSnapshot>(ctx_path, 2 * 1024 * 1024)
            {
                snap.worker_mode = Some(launched.worker_mode);
                if let Some(ms) = launched.get_protocol_setup_ms() {
                    snap.protocol_setup_ms = Some(ms);
                }
                let _ = atomic_write_json(ctx_path, &snap, AtomicWriteOptions::non_durable());
            }

            let (effective_model, model_fallback, current_raw_log) = {
                let mut g = handle.lock().unwrap_or_else(|e| e.into_inner());
                g.status = status;
                g.ended_at = Some(ended_at);
                g.exit_code = exit_code;
                g.duration_ms = duration_ms;
                (
                    g.effective_model.clone(),
                    g.model_fallback,
                    g.raw_log.clone(),
                )
            };

            let failure_category = if status != RunStatus::Failed {
                None
            } else if timed_out {
                Some(RunFailureCategory::Timeout)
            } else if rate_limit_kind == Some(RateLimitOrQuotaKind::QuotaExhausted) {
                Some(RunFailureCategory::QuotaExhausted)
            } else if rate_limit_kind == Some(RateLimitOrQuotaKind::RateLimit) {
                Some(RunFailureCategory::RateLimit)
            } else if degraded_empty_reply {
                Some(RunFailureCategory::ContextOverflow)
            } else if outputs.spawn_error_msg.is_some() || exit_code == Some(127) {
                Some(RunFailureCategory::InfraError)
            } else {
                Some(RunFailureCategory::ExecutionError)
            };

            let recovery = if status == RunStatus::Failed && !timed_out {
                if let Some(rl) = rate_limit_kind {
                    let from_err = driver_result
                        .error_message
                        .as_deref()
                        .and_then(|msg| recovery_hint(msg, Some(rl), ended_at));
                    if from_err.as_ref().is_some_and(|r| r.cooldown_ms.is_some()) {
                        from_err
                    } else {
                        recovery_hint(&rate_limit_input, Some(rl), ended_at)
                    }
                } else {
                    let hint_src = driver_result
                        .error_message
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&current_raw_log);
                    recovery_hint(hint_src, None, ended_at)
                }
            } else {
                None
            };

            let error_summary = if status == RunStatus::Succeeded {
                None
            } else if hibernation.hibernated {
                Some("等待回复超时，已休眠并释放工作区锁，回复下方问题即可继续".to_string())
            } else if handle_cancelled {
                Some("已手动停止".to_string())
            } else if timed_out {
                Some(
                    timeout_detail
                        .message
                        .clone()
                        .unwrap_or_else(|| "运行超时".to_string()),
                )
            } else if let Some(ref rec) = recovery {
                Some(rec.message.clone())
            } else if degraded_empty_reply {
                let in_tok = pre_usage.map(|u| u.input_tokens).unwrap_or(pre_peak_ctx);
                let out_tok = pre_usage.map(|u| u.output_tokens).unwrap_or(0);
                Some(format!(
                    "模型返回空响应（输入 {in_tok} / 输出 {out_tok} tokens），疑似触及上下文窗口上限，建议执行 /compact 后重试"
                ))
            } else {
                outputs
                    .spawn_error_msg
                    .clone()
                    .or_else(|| driver_result.error_message.clone())
                    .or_else(|| {
                        let code_str = exit_code
                            .map(|c| c.to_string())
                            .unwrap_or_else(|| "?".to_string());
                        Some(format!("进程异常退出（code {code_str}）"))
                    })
            };

            let terminal_status = match status {
                RunStatus::Succeeded => RunTerminalStatus::Succeeded,
                RunStatus::Cancelled => RunTerminalStatus::Cancelled,
                RunStatus::Failed | RunStatus::Running => RunTerminalStatus::Failed,
            };
            let trace_final = {
                let mut tc = launched
                    .trace_collector
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                tc.finalize_run(FinalizeRunInput {
                    status: terminal_status,
                    exit_code,
                    duration_ms,
                    code_changed: Some(code_changed),
                    error_summary: error_summary.clone(),
                })
            };
            {
                let tc_clone = Arc::clone(&launched.trace_collector);
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(mut tc) = tc_clone.lock() {
                        tc.flush_sync();
                    }
                })
                .await;
            }

            let effective_usage = outputs.authoritative_usage.clone().or(trace_final.usage.clone());
            let cost_summary = compute_run_cost(
                effective_usage.as_ref(),
                &model_spec,
                billing_mode,
                &quota_pool,
                None,
            );
            let _ = atomic_write_file(
                &log_path,
                &sanitize_output(&current_raw_log, MAX_RUN_LOG_BYTES).text,
                AtomicWriteOptions::default(),
            );

            let will_retry_transient_handshake = opts.action != AgentAction::Review
                && opts.action != AgentAction::Ask
                && is_transient_acp_handshake_failure(&TransientAcpHandshakeCheck {
                    driver_id: launched.driver_id,
                    handshake_failed: driver_result.handshake_failed,
                    cancelled: handle_cancelled,
                    timed_out: launched.is_timed_out(),
                    rate_limited,
                    spawn_error_msg: outputs.spawn_error_msg.as_deref(),
                    exit_code,
                    code_changed,
                    retried_transient_handshake: opts.retried_transient_handshake,
                    action: opts.action,
                    error_summary: error_summary.as_deref(),
                });

            if !will_retry_transient_handshake {
                let normalized_input_tokens = effective_usage.as_ref().map(|u| {
                    u.input_tokens.max(
                        u.uncached_input_tokens + u.cache_read_tokens + u.cache_write_tokens,
                    )
                });
                record_model_run_outcome(&ModelRunOutcomeInput {
                    harness: target.harness.as_str().to_string(),
                    model: target.model.clone(),
                    action: opts.action,
                    status,
                    duration_ms,
                    quota_pool: Some(quota_pool.clone()),
                    rate_limited,
                    timed_out,
                    model_fallback: model_fallback == Some(true),
                    model_unavailable: false,
                    cooldown_ms: rate_limited
                        .then(|| recovery.as_ref().and_then(|r| r.cooldown_ms).unwrap_or(5 * 60_000)),
                    now: None,
                    tokens: effective_usage.as_ref().map(|u| u.total_tokens),
                    input_tokens: normalized_input_tokens,
                    cache_read_tokens: effective_usage.as_ref().map(|u| u.cache_read_tokens),
                    api_cost_usd: Some(cost_summary.api_cost_usd),
                    equivalent_cost_usd: Some(cost_summary.equivalent_cost_usd),
                    tool_calls: trace_final.tool_calls_count,
                });
            }

            let mut final_record = launched.initial_run_record.clone();
            final_record.handoff_mode = Some(effective_handoff_mode);
            final_record.status = status;
            final_record.ended_at = Some(ended_at);
            final_record.exit_code = exit_code;
            final_record.duration_ms = duration_ms;
            if let Some(ref em) = effective_model {
                final_record.effective_model = Some(em.clone());
            }
            if model_fallback == Some(true) {
                final_record.model_fallback = Some(true);
            }
            if let Some(ref sid) = outputs.captured_session_id {
                final_record.native_session_id = Some(sid.clone());
            }
            if rate_limited {
                final_record.rate_limited = Some(true);
            }
            if let Some(hf) = driver_result.handshake_failed {
                final_record.handshake_failed = Some(hf);
            }
            final_record.failure_category = failure_category;
            final_record.error_summary = error_summary.clone();
            if let Some(ref u) = effective_usage {
                final_record.usage = Some(u.clone());
                final_record.usage_source = Some(RunUsageSource::Reported);
            }
            final_record.cost = Some(cost_summary);
            final_record.turns_count = outputs.authoritative_turns_count.or(trace_final.turns_count);
            final_record.tool_calls_count = trace_final.tool_calls_count;
            final_record.tool_error_count = trace_final.tool_error_count;
            final_record.compaction_count = trace_final.compaction_count;
            final_record.peak_context_tokens = trace_final.peak_context_tokens;
            final_record.context_window = trace_final.context_window;
            final_record.llm_duration_ms = Some(trace_final.llm_duration_ms);
            final_record.tool_duration_ms = Some(trace_final.tool_duration_ms);
            final_record.ttft_ms = trace_final.ttft_ms;
            if trace_final.trace_truncated {
                final_record.trace_truncated = Some(true);
            }
            final_record.code_changed = Some(code_changed);
            if let Some(ref wip) = wip_commit_hash {
                final_record.wip_commit_hash = Some(wip.clone());
            }

            upsert_task_run(
                &base,
                &opts.task_id,
                final_record.clone(),
                UpsertTaskRunOptions::default(),
            )
            .await?;
            persisted_final_run = true;
            persisted_final_record = Some(final_record.clone());

            // Transient pre-dispatch ACP handshake failure single-hop short-backoff retry.
            if will_retry_transient_handshake {
                let retry_token = deps.supervisor.begin_pipeline_cancellation_scope(&task_key);
                let proceed =
                    wait_abortable(resolve_acp_handshake_retry_delay_ms(), &retry_token).await;
                deps.supervisor
                    .end_pipeline_cancellation_scope(&task_key, &retry_token);
                let now_cancelled = handle.lock().map(|g| g.cancelled).unwrap_or(false);
                if proceed && !now_cancelled {
                    deps.supervisor
                        .clear_pipeline_phase(&base, &opts.task_id, &run_id);
                    (deps.emit)(json!({
                        "type": "run.ended",
                        "root": base.to_string_lossy(),
                        "taskId": opts.task_id,
                        "run": final_record,
                        "ephemeral": true,
                    }));
                    let mut retry_opts = opts.clone();
                    retry_opts.runner_override = Some(target.clone());
                    retry_opts.retried_transient_handshake = true;
                    retry_opts.parent_run_id = Some(run_id.clone());
                    retry_opts.consume_queued_turn_id = None;
                    let _ = (deps.start_run)(retry_opts).await?;
                    settled_update_emitted = true;
                    return Ok(());
                }
                if let Ok(mut g) = handle.lock() {
                    g.cancelled = true;
                }
                let mut cancelled_record = final_record;
                cancelled_record.status = RunStatus::Cancelled;
                cancelled_record.ended_at = Some(now_ms());
                cancelled_record.error_summary = Some("已手动停止".to_string());
                upsert_task_run(
                    &base,
                    &opts.task_id,
                    cancelled_record.clone(),
                    UpsertTaskRunOptions::default(),
                )
                .await?;
                release_run_busy_state();
                (deps.emit)(json!({
                    "type": "run.ended",
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                    "run": cancelled_record,
                }));
                (deps.emit)(json!({
                    "type": "task.updated",
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                }));
                settled_update_emitted = true;
                return Ok(());
            }

            // Native ACP `/compact` failure falls back transparently to deterministic compaction.
            if opts.force_native_compact
                && !succeeded
                && !handle_cancelled
                && !hibernation.hibernated
                && let Some(ref fallback_compact) = deps.fallback_deterministic_compact
            {
                let _ = deps
                    .sessions
                    .invalidate_session(
                        &base,
                        &opts.task_id,
                        &bucket_key,
                        matched_bucket_key.as_deref(),
                    )
                    .await;
                fallback_compact(base.clone(), opts.task_id.clone()).await?;
                release_run_busy_state();
                (deps.emit)(json!({
                    "type": "run.ended",
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                    "run": final_record,
                }));
                (deps.emit)(json!({
                    "type": "task.updated",
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                }));
                settled_update_emitted = true;
                (deps.drain_next_queued_turn)(base.clone(), opts.task_id.clone()).await;
                return Ok(());
            }

            let final_reply = if !raw_reply_text.is_empty() {
                raw_reply_text
            } else if hibernation.hibernated {
                "等待回复超时，当前会话已休眠并释放工作区锁。请直接回复下方问题以继续。".to_string()
            } else if succeeded {
                "已完成本轮处理。".to_string()
            } else {
                error_summary
                    .clone()
                    .unwrap_or_else(|| "执行失败。".to_string())
            };

            let recent_trace_events = launched
                .trace_collector
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_recent_memory_events(2000);
            let steps_summary = summarize_trace_steps(&recent_trace_events, Some(&code_root));

            // Persist conversation reply message.
            let mut latest_message_id: Option<String> = None;
            if opts.action == AgentAction::Summarize {
                (deps.resolve_summary_waiter)(
                    opts.summarize_token.as_deref(),
                    SummaryCompletion {
                        succeeded,
                        reply_text: final_reply,
                        timed_out,
                        reason: if timed_out {
                            Some("timeout".to_string())
                        } else if !succeeded {
                            error_summary.clone()
                        } else {
                            None
                        },
                    },
                );
            } else if opts.action == AgentAction::Ask {
                if succeeded {
                    let report = parse_consultation_from_reply(&ParseConsultationInput {
                        reply_text: &final_reply,
                        oracle_harness: target.harness.as_str(),
                        oracle_model: effective_model.as_deref().unwrap_or(&target.model),
                        question: opts
                            .consultation_question
                            .as_deref()
                            .unwrap_or(&opts.user_text),
                        consulted_code_tree_hash: code_tree_before.as_deref(),
                    });
                    let mut msg_input =
                        AppendTaskMessageInput::new(TaskMessageRole::System, report.summary.clone());
                    msg_input.run_id = Some(run_id.clone());
                    msg_input.harness = Some(target.harness.as_str().to_string());
                    msg_input.model = Some(target.model.clone());
                    msg_input.effective_model = effective_model.clone();
                    msg_input.model_fallback = model_fallback;
                    msg_input.steps_summary = steps_summary;
                    msg_input.consultation = Some(report);
                    let appended = append_task_message(&base, &opts.task_id, msg_input, None).await?;
                    latest_message_id = Some(appended.message.id);
                }
            } else if opts.action == AgentAction::Review && succeeded {
                let current_obs = match review_post_observation.clone() {
                    Some(obs) => Some(obs),
                    None => inspect_task_worktree(
                        &base,
                        &opts.task_id,
                        InspectTaskWorktreeOptions {
                            fresh: true,
                            ..Default::default()
                        },
                    )
                    .await
                    .ok()
                    .map(|insp| ReviewObservation {
                        code_tree_hash: insp.code_tree_hash,
                        base_head: insp.base_head,
                        current_base_branch_head: insp.current_base_branch_head,
                    }),
                };

                let mut report = parse_review_report_from_reply(&ParseReviewReportInput {
                    reply_text: &final_reply,
                    reviewer_harness: target.harness.as_str(),
                    reviewer_model: effective_model.as_deref().unwrap_or(&target.model),
                    reviewed_code_tree_hash: code_tree_before.as_deref(),
                    reviewed_base_branch_head: base_branch_head_before.as_deref(),
                    reviewed_commit: head_before.as_deref(),
                    reviewer_session_id: outputs.captured_session_id.as_deref(),
                });

                let pinned = launched
                    .initial_run_record
                    .review_input
                    .as_ref()
                    .expect("review run must have review_input");
                let snapshot = pinned.snapshot.as_ref();
                let keys = launched
                    .review_meta
                    .as_ref()
                    .map(|m| m.keys.clone())
                    .or_else(|| {
                        snapshot.map(|s| mgs_core::review_evidence::ReviewKeys {
                            requirements: s.requirements.clone(),
                            scope: s.scope.clone(),
                        })
                    })
                    .unwrap_or_else(|| review_keys(&task, &opts.user_text));

                let is_pinned_mode = launched
                    .review_meta
                    .as_ref()
                    .is_some_and(|m| m.mode == ReviewMode::Pinned)
                    || snapshot.is_some();
                let coverage = if is_pinned_mode {
                    if launched.review_copy.as_ref().is_some_and(|c| c.intact())
                        && let Some(snap) = snapshot
                    {
                        snap.coverage
                    } else {
                        ReviewEvidenceCoverage::Partial
                    }
                } else if review_post_observation.as_ref().is_some_and(|obs| {
                    code_tree_before.is_some()
                        && base_branch_head_before.is_some()
                        && obs.code_tree_hash == code_tree_before
                        && obs.current_base_branch_head == base_branch_head_before
                }) {
                    ReviewEvidenceCoverage::Full
                } else {
                    ReviewEvidenceCoverage::Partial
                };

                report.evidence = Some(ReviewEvidence {
                    dispatch_seq,
                    baseline_head: pinned.baseline_head.clone(),
                    requirements: keys.requirements,
                    scope: keys.scope,
                    coverage,
                });

                let md_text = sanitize_output(&format_review_report_markdown(&report), 256 * 1024).text;
                let report_verdict = report.verdict;
                let report_id = report.id.clone();
                let report_summary = report.summary.clone();
                let findings_count = report.findings.as_ref().map(|f| f.len()).unwrap_or(0);

                let mut msg_input = AppendTaskMessageInput::new(TaskMessageRole::Reviewer, md_text);
                msg_input.review_observation = current_obs;
                msg_input.run_id = Some(run_id.clone());
                msg_input.harness = Some(target.harness.as_str().to_string());
                msg_input.model = Some(target.model.clone());
                msg_input.effective_model = effective_model.clone();
                msg_input.model_fallback = model_fallback;
                msg_input.steps_summary = steps_summary;
                msg_input.review_report = Some(report);

                let appended = append_task_message(&base, &opts.task_id, msg_input, None).await?;
                latest_message_id = Some(appended.message.id);

                if report_verdict == ReviewVerdict::Block
                    && appended
                        .state
                        .latest_review
                        .as_ref()
                        .map(|r| r.id.as_str())
                        == Some(report_id.as_str())
                {
                    let review_task_title = read_task_state(&base, &opts.task_id)
                        .ok()
                        .filter(|s| !s.title.is_empty())
                        .map(|s| s.title)
                        .unwrap_or_else(|| opts.task_id.clone());
                    let body = if !report_summary.is_empty() {
                        report_summary
                    } else {
                        format!("发现 {findings_count} 条建议，请决定是否让主程修复")
                    };
                    (deps.emit)(json!({
                        "type": "task.attention",
                        "kind": "review_block",
                        "root": base.to_string_lossy(),
                        "taskId": opts.task_id,
                        "taskTitle": review_task_title,
                        "title": "Mangosteen · 异构审查发现阻塞项",
                        "body": body,
                        "at": now_ms(),
                    }));
                }
            } else {
                let mut persisted_reply_text = final_reply.clone();
                let mut persisted_attachments = None;
                let mut rewrite_media_text = None;
                if let Ok(ingested) = collect_and_ingest_run_media(IngestRunMediaInput {
                    project_root: base.clone(),
                    task_id: opts.task_id.clone(),
                    code_root: handle_code_root.clone(),
                    is_general,
                    harness: target.harness,
                    session_id: outputs.captured_session_id.clone(),
                    started_at,
                    reply_text: final_reply,
                    captured_media: outputs.captured_media,
                    pre_run_snapshot: pre_run_image_snapshot,
                    overrides: None,
                })
                .await
                {
                    persisted_reply_text = ingested.rewritten_reply_text;
                    rewrite_media_text = ingested.rewrite_text;
                    if !ingested.attachments.is_empty() {
                        persisted_attachments = Some(ingested.attachments);
                    }
                }

                let normalized_questions = if hibernation.hibernated {
                    normalize_persisted_questions(Some(&hibernation.questions))
                } else if succeeded {
                    normalize_persisted_questions(Some(&outputs.structured_questions))
                } else {
                    Vec::new()
                };
                let persisted_questions =
                    (!normalized_questions.is_empty()).then_some(normalized_questions);

                if opts.action == AgentAction::Plan
                    && succeeded
                    && persisted_questions.is_none()
                    && should_persist_plan_reply(&persisted_reply_text, plan_hash_before.is_some())
                {
                    let plan_hash_after = compute_plan_hash(
                        read_task_plan_markdown(&base, &opts.task_id)
                            .ok()
                            .flatten()
                            .as_deref(),
                    );
                    if plan_hash_after == plan_hash_before {
                        let _ = write_task_plan_markdown(&base, &opts.task_id, &persisted_reply_text);
                    }
                }

                let persisted_blocks = build_message_timeline_blocks(
                    &recent_trace_events,
                    &persisted_reply_text,
                    Some(&code_root),
                    rewrite_media_text.as_deref().map(|f| {
                        let f_ref: &dyn Fn(&str) -> String = f;
                        f_ref
                    }),
                );

                let mut msg_input =
                    AppendTaskMessageInput::new(TaskMessageRole::Assistant, persisted_reply_text);
                msg_input.mode = opts.mode;
                msg_input.run_id = Some(run_id.clone());
                msg_input.harness = Some(target.harness.as_str().to_string());
                msg_input.model = Some(target.model.clone());
                msg_input.effective_model = effective_model.clone();
                msg_input.model_fallback = model_fallback;
                msg_input.attachments = persisted_attachments;
                msg_input.questions = persisted_questions.clone();
                msg_input.steps_summary = steps_summary;
                msg_input.blocks = persisted_blocks;

                let appended = append_task_message(&base, &opts.task_id, msg_input, None).await?;
                latest_message_id = Some(appended.message.id);

                if let Some(ref qs) = persisted_questions {
                    let q_task_title = read_task_state(&base, &opts.task_id)
                        .ok()
                        .filter(|s| !s.title.is_empty())
                        .map(|s| s.title)
                        .unwrap_or_else(|| opts.task_id.clone());
                    let body = if qs.len() == 1 {
                        qs[0].title.clone()
                    } else {
                        format!("共 {} 个问题：{}", qs.len(), qs[0].title)
                    };
                    (deps.emit)(json!({
                        "type": "task.attention",
                        "kind": "attention",
                        "root": base.to_string_lossy(),
                        "taskId": opts.task_id,
                        "taskTitle": q_task_title,
                        "title": "Mangosteen · 模型提出了问题等待回复",
                        "body": body,
                        "at": now_ms(),
                    }));
                }
            }

            // Persist provider session cursor with persisted monotonic dispatch_seq.
            if opts.action == AgentAction::Summarize || opts.action == AgentAction::Ask {
                // Intentionally skipped.
            } else if (succeeded || (hibernation.hibernated && hibernation.clean))
                && let Some(ref sid) = outputs.captured_session_id
            {
                if opts.action != AgentAction::Review {
                    let mut effective_synced_msg_id = latest_message_id.clone();
                    if opts.force_native_compact
                        && let Some(prev_synced) = existing_cursor
                            .as_ref()
                            .and_then(|c| c.last_synced_message_id.as_deref())
                        && let Ok(post_compact_task) = read_task_state(&base, &opts.task_id)
                    {
                        let prev_idx = post_compact_task
                            .messages
                            .iter()
                            .position(|m| m.id == prev_synced);
                        let compact_user_idx = opts.user_message_id.as_deref().and_then(|uid| {
                            post_compact_task.messages.iter().position(|m| m.id == uid)
                        });
                        let has_intervening = prev_idx.is_none()
                            || match (prev_idx, compact_user_idx) {
                                (Some(p), Some(c)) => c > p + 1,
                                _ => false,
                            };
                        if has_intervening {
                            effective_synced_msg_id = Some(prev_synced.to_string());
                        }
                    }
                    let after_base_head = after_workspace
                        .as_ref()
                        .and_then(|w| w.current_base_branch_head.as_deref())
                        .or(base_branch_head_before.as_deref());
                    deps.sessions
                        .commit_cursor_on_success(CommitCursorOnSuccessInput {
                            root: &base,
                            task_id: &opts.task_id,
                            bucket_key: &bucket_key,
                            target: &target,
                            session_id: sid,
                            latest_message_id: effective_synced_msg_id.as_deref(),
                            run_id: &run_id,
                            ended_at,
                            dispatch_seq,
                            after_code_tree_hash: after_code_tree_hash.as_deref(),
                            after_head: after_snapshot_commit
                                .as_deref()
                                .or(after_head.as_deref()),
                            after_base_branch_head: Some(after_base_head),
                            action: opts.action,
                            output_language,
                            mcp_signature: mcp_signature.as_deref(),
                            reuse_key: reuse_key.as_deref(),
                        })
                        .await?;
                }
            } else if !succeeded && !handle_cancelled && !hibernation.hibernated {
                let fail_reason = error_summary
                    .clone()
                    .unwrap_or_else(|| "运行失败".to_string());
                update_task_meta(
                    &base,
                    &opts.task_id,
                    UpdateTaskMetaPatch {
                        attention_reason: Some(Some(fail_reason.clone())),
                        ..Default::default()
                    },
                    UpdateTaskMetaOptions::default(),
                )
                .await?;
                let fail_task_title = read_task_state(&base, &opts.task_id)
                    .ok()
                    .filter(|s| !s.title.is_empty())
                    .map(|s| s.title)
                    .unwrap_or_else(|| opts.task_id.clone());
                (deps.emit)(json!({
                    "type": "task.attention",
                    "kind": "attention",
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                    "taskTitle": fail_task_title,
                    "title": "Mangosteen · 任务运行失败",
                    "body": fail_reason,
                    "at": now_ms(),
                }));
            }
            settled_post_run = true;

            // Prune superseded review snapshot refs & manifests on open tasks.
            if opts.action != AgentAction::Summarize && opts.action != AgentAction::Ask && !is_general
            {
                prune_superseded_review_artifacts(&base, &opts.task_id, None);
            }

            // Incrementally merge touched files into task.compacted_files and refresh handoff.md.
            if opts.action != AgentAction::Summarize
                && opts.action != AgentAction::Ask
                && let Ok(mut latest_task) = read_task_state(&base, &opts.task_id)
            {
                let seed_files = match &latest_task.compacted_files {
                    None => extract_trace_file_ops(&base, &opts.task_id, None),
                    Some(f) => f.clone(),
                };
                let after_changed_files = after_workspace
                    .as_ref()
                    .and_then(|w| w.changed_files.as_ref())
                    .cloned()
                    .unwrap_or_default();
                let has_new_touched = !trace_final.touched_files.modified.is_empty()
                    || !trace_final.touched_files.read.is_empty()
                    || !after_changed_files.is_empty();
                if has_new_touched || latest_task.compacted_files.is_none() {
                    let mut combined_modified = trace_final.touched_files.modified.clone();
                    combined_modified.extend(after_changed_files);
                    let merged = merge_compacted_file_ops(
                        Some(&seed_files),
                        CompactedFileOpsDelta {
                            modified: &combined_modified,
                            read: &trace_final.touched_files.read,
                        },
                    );
                    if let Ok(updated) = update_task_meta(
                        &base,
                        &opts.task_id,
                        UpdateTaskMetaPatch {
                            compacted_files: Some(Some(merged)),
                            ..Default::default()
                        },
                        UpdateTaskMetaOptions::default(),
                    )
                    .await
                    {
                        latest_task = updated;
                    }
                }
                if let Ok(handoff_path) = task_handoff_path(&base, &opts.task_id) {
                    let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
                        project_root: &base,
                        task: &latest_task,
                        workspace: after_workspace.as_ref(),
                        recent_commit_subjects: None,
                        recent_commands: Some(&trace_final.recent_commands),
                    });
                    let _ = atomic_write_file(&handoff_path, &md, AtomicWriteOptions::non_durable());
                }
            }

            // Zero-overhead passive check claiming BEFORE releasing busy state & emitting run.ended.
            let mut claimed_snap = None;
            if succeeded && is_coding_run {
                let verified_results = launched
                    .resolve_reusable_checks(after_code_tree_hash.as_deref())
                    .await;
                if !verified_results.is_empty()
                    && let Ok(Some(snap)) = claim_verified_task_checks(
                        &base,
                        &opts.task_id,
                        Some(&verified_results),
                        ClaimVerifiedTaskChecksOptions {
                            code_tree_hash: after_code_tree_hash.clone(),
                            base_branch_head: after_workspace
                                .as_ref()
                                .and_then(|w| w.current_base_branch_head.clone())
                                .or_else(|| base_branch_head_before.clone()),
                            changed_files: after_workspace
                                .as_ref()
                                .and_then(|w| w.changed_files.clone()),
                            diff_stats: after_workspace.as_ref().and_then(|w| w.diff_stats),
                        },
                    )
                    .await
                {
                    claimed_snap = Some(snap);
                    if let Ok(post_claim_task) = read_task_state(&base, &opts.task_id)
                        && let Ok(handoff_path) = task_handoff_path(&base, &opts.task_id)
                    {
                        let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
                            project_root: &base,
                            task: &post_claim_task,
                            workspace: after_workspace.as_ref(),
                            recent_commit_subjects: None,
                            recent_commands: Some(&trace_final.recent_commands),
                        });
                        let _ = atomic_write_file(&handoff_path, &md, AtomicWriteOptions::non_durable());
                    }
                }
            }

            // State-Before-Event: release in-memory run/pipeline busy flags BEFORE broadcasting
            // `run.ended` and `task.updated`.
            release_run_busy_state();
            (deps.emit)(json!({
                "type": "run.ended",
                "root": base.to_string_lossy(),
                "taskId": opts.task_id,
                "run": final_record,
                "automation": opts.automation,
            }));
            (deps.emit)(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": opts.task_id,
            }));
            settled_update_emitted = true;

            if succeeded && is_coding_run && should_notify_ready {
                let ready_task_title = read_task_state(&base, &opts.task_id)
                    .ok()
                    .filter(|s| !s.title.is_empty())
                    .map(|s| s.title)
                    .unwrap_or_else(|| opts.task_id.clone());
                let ready_body = if claimed_snap
                    .as_ref()
                    .is_some_and(|s| s.partial != Some(true))
                {
                    "本轮代码改动已完成，轮内已覆盖全部项目 Checks，可以查看 Diff、发起审查或直接合并交付。"
                } else {
                    "本轮代码改动已完成，可以查看 Diff、按需运行 Checks / 审查或直接合并交付。"
                };
                (deps.emit)(json!({
                    "type": "task.attention",
                    "kind": "ready_to_deliver",
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                    "taskTitle": ready_task_title,
                    "title": "Mangosteen · 产码已完成，待审查或交付",
                    "body": ready_body,
                    "at": now_ms(),
                }));
            }

            // A review retry or independent /ask oracle must not resume the lead queue.
            if opts.retry.is_none()
                && opts.action != AgentAction::Ask
                && !handle_cancelled
                && !hibernation.hibernated
            {
                (deps.drain_next_queued_turn)(base.clone(), opts.task_id.clone()).await;
            }

            Ok(())
        }
        .await;

        // Guaranteed teardown & error fallback (mirrors `.catch()` + `finally`).
        release_lock_once();
        release_worker_once(false, "pipeline_finally");
        if let Some(rc) = launched.review_copy.take() {
            rc.dispose();
        }

        if let Err(err) = settlement_res {
            let ended_at = now_ms();
            let raw_log_snap = {
                let mut g = handle.lock().unwrap_or_else(|e| e.into_inner());
                g.status = RunStatus::Failed;
                g.ended_at = Some(ended_at);
                g.raw_log.clone()
            };
            let still_exists = task_still_exists();
            if still_exists {
                let _ = atomic_write_file(
                    &log_path,
                    &sanitize_output(&raw_log_snap, MAX_RUN_LOG_BYTES).text,
                    AtomicWriteOptions::default(),
                );
            }
            release_run_busy_state();
            let msg = err.message;
            if still_exists && (!persisted_final_run || !settled_post_run) {
                let mut fallback_rec =
                    persisted_final_record.unwrap_or_else(|| launched.initial_run_record.clone());
                fallback_rec.status = RunStatus::Failed;
                fallback_rec.failure_category = Some(RunFailureCategory::ExecutionError);
                fallback_rec.ended_at = Some(ended_at);
                fallback_rec.error_summary = Some(msg.clone());
                let _ = upsert_task_run(
                    &base,
                    &opts.task_id,
                    fallback_rec,
                    UpsertTaskRunOptions::default(),
                )
                .await;
            }
            if opts.action == AgentAction::Summarize {
                (deps.resolve_summary_waiter)(
                    opts.summarize_token.as_deref(),
                    SummaryCompletion {
                        succeeded: false,
                        reply_text: String::new(),
                        timed_out: false,
                        reason: Some(msg),
                    },
                );
            } else if opts.action != AgentAction::Ask && still_exists {
                let _ = update_task_meta(
                    &base,
                    &opts.task_id,
                    UpdateTaskMetaPatch {
                        attention_reason: Some(Some(msg)),
                        ..Default::default()
                    },
                    UpdateTaskMetaOptions::default(),
                )
                .await;
            }
            (deps.emit)(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": opts.task_id,
            }));
            let was_cancelled = handle.lock().map(|g| g.cancelled).unwrap_or(false);
            if opts.retry.is_none()
                && opts.action != AgentAction::Ask
                && still_exists
                && !was_cancelled
            {
                (deps.drain_next_queued_turn)(base.clone(), opts.task_id.clone()).await;
            }
        } else {
            release_run_busy_state();
            if !settled_update_emitted {
                (deps.emit)(json!({
                    "type": "task.updated",
                    "root": base.to_string_lossy(),
                    "taskId": opts.task_id,
                }));
            }
        }
    }
}
