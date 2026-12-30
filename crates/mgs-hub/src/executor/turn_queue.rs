//! Unified turn dispatcher & peek-then-ack persistent queue drainer.
//! Ensures `/check` and `/compact` hold busy reservations, never stall subsequent
//! queued turns, and never drop queued turns on startup failures.
//!
//! Mirrors `src/hub/executor/turn_queue.ts`.

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use mgs_core::engine::{
    AppendTaskMessageInput, CaptureTaskWorktreeCheckpointOptions, EnqueueTurnInput,
    InspectTaskWorktreeOptions, RunTaskChecksOptions, UpdateTaskMetaOptions, UpdateTaskMetaPatch,
    append_task_message, capture_task_message_checkpoint, clear_task_provider_sessions,
    delete_worktree_snapshot_ref, enqueue_turn, inspect_task_worktree, is_general_workspace,
    peek_queued_turn, read_task_state, remove_queued_turn, remove_task_message, run_task_checks,
    task_handoff_path, update_task_meta,
};
use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_file, canonical_root, with_project_write_lock,
};
use mgs_core::task_engine::ClearProviderSessionsOptions;
use mgs_protocol::{
    AgentAction, MangosteenError, MangosteenErrorCode, MangosteenResult, ModelTarget,
    ResolvedOutputLanguage, RunDispatchReason, SlashCommandKind, SteerMode, TaskChecksSnapshot,
    TaskInteractionMode, TaskMessage, TaskMessageCheckpoint, TaskMessageRole, TaskStatus,
    detect_language_from_text,
};
use serde_json::json;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::context_brief::{
    BuildDeterministicCompactionInput, BuildLivingHandoffInput, WorkspaceSignalSummary,
    build_deterministic_compaction, build_living_handoff_markdown,
};
use crate::drivers::types::SteerInput;
use crate::prompt::{SteerPromptInput, build_steer_prompt_text};

use super::post_run_pipeline::StartRunFn;
use super::run_supervisor::RunSupervisor;
use super::types::{
    ConsultTaskInput, ConsultTaskResult, DispatchMode, DispatchTurnInput, DispatchTurnKind,
    DispatchTurnResult, ExecutorEventEmitter, PipelinePhaseName, StartRunOptions, make_task_key,
    now_ms, parse_slash_command,
};

fn build_default_plan_prompt(is_general: bool, messages: &[TaskMessage]) -> String {
    let recent_user_text = messages
        .iter()
        .filter(|m| m.role == TaskMessageRole::User && !m.text.trim().is_empty())
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|m| m.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let use_chinese = !recent_user_text.trim().is_empty()
        && detect_language_from_text(Some(&recent_user_text)) == ResolvedOutputLanguage::ZhCn;
    if use_chinese {
        if is_general {
            "请梳理当前讨论并撰写或更新结构化方案文档（plan.md）。".to_string()
        } else {
            "请分析当前需求并撰写或更新技术方案（plan.md）。".to_string()
        }
    } else if is_general {
        "Synthesize the current discussion and write or update a structured plan document (plan.md)."
            .to_string()
    } else {
        "Analyze the current request and write or update a structured technical plan (plan.md)."
            .to_string()
    }
}

pub fn bridge_cancellation_to_watch(token: CancellationToken) -> watch::Receiver<bool> {
    let (tx, rx) = watch::channel(token.is_cancelled());
    if !token.is_cancelled()
        && let Ok(rt) = tokio::runtime::Handle::try_current()
    {
        rt.spawn(async move {
            token.cancelled().await;
            let _ = tx.send(true);
        });
    }
    rx
}

#[derive(Debug, Clone)]
pub struct NativeCompactRequest {
    pub raw_text: String,
    pub rest: String,
    pub user_message_id: String,
    pub runner_override: Option<ModelTarget>,
    pub consume_queued_turn_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NativeCompactOutcome {
    pub handled: bool,
    pub kind: Option<DispatchTurnKind>,
    pub run_id: Option<String>,
}

pub type ConsultTaskFn = Arc<
    dyn Fn(
            PathBuf,
            String,
            ConsultTaskInput,
        ) -> Pin<Box<dyn Future<Output = MangosteenResult<ConsultTaskResult>> + Send>>
        + Send
        + Sync,
>;

pub type TryNativeCompactFn = Arc<
    dyn Fn(
            PathBuf,
            String,
            NativeCompactRequest,
        ) -> Pin<Box<dyn Future<Output = MangosteenResult<NativeCompactOutcome>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub struct TurnDispatcherDeps {
    pub supervisor: RunSupervisor,
    pub emit: ExecutorEventEmitter,
    pub start_run: StartRunFn,
    pub consult_task: Option<ConsultTaskFn>,
    pub try_native_compact: Option<TryNativeCompactFn>,
}

struct DrainState {
    draining_tasks: HashSet<String>,
    drain_again_tasks: HashSet<String>,
}

#[derive(Clone)]
pub struct TurnDispatcher {
    deps: TurnDispatcherDeps,
    drain_state: Arc<Mutex<DrainState>>,
}

impl TurnDispatcher {
    pub fn new(deps: TurnDispatcherDeps) -> Self {
        Self {
            deps,
            drain_state: Arc::new(Mutex::new(DrainState {
                draining_tasks: HashSet::new(),
                drain_again_tasks: HashSet::new(),
            })),
        }
    }

    async fn capture_checkpoint_safe(
        &self,
        base: &Path,
        task_id: &str,
        msg_id: &str,
        skip_lock: bool,
    ) -> Option<TaskMessageCheckpoint> {
        capture_task_message_checkpoint(
            base,
            task_id,
            msg_id,
            CaptureTaskWorktreeCheckpointOptions { skip_lock },
        )
        .await
        .ok()
    }

    async fn execute_check_command(
        &self,
        base: &Path,
        task_id: &str,
        raw_text: &str,
    ) -> MangosteenResult<(TaskChecksSnapshot, bool)> {
        let msg_id = format!("msg-{}", hex::encode(rand::random::<[u8; 5]>()));
        let checkpoint = self
            .capture_checkpoint_safe(base, task_id, &msg_id, false)
            .await;
        let mut msg_in = AppendTaskMessageInput::new(TaskMessageRole::User, raw_text.trim());
        msg_in.id = Some(msg_id);
        msg_in.slash_command = Some(SlashCommandKind::Check);
        msg_in.checkpoint = checkpoint;
        append_task_message(base, task_id, msg_in, None).await?;

        let key = make_task_key(base, task_id);
        let phase_run_id = format!("chk-{:x}", now_ms());
        let cancel_token = self.deps.supervisor.begin_pipeline_cancellation_scope(&key);
        self.deps.supervisor.set_pipeline_phase(
            base,
            task_id,
            &phase_run_id,
            PipelinePhaseName::Checks,
            None,
        );

        let sup_cb = self.deps.supervisor.clone();
        let base_cb = base.to_path_buf();
        let task_cb = task_id.to_string();
        let phase_cb = phase_run_id.clone();

        let signal_rx = bridge_cancellation_to_watch((*cancel_token).clone());
        let check_res = run_task_checks(
            base,
            task_id,
            RunTaskChecksOptions {
                check_ids: None,
                post_system_message: true,
                force_fresh: false,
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

        self.deps
            .supervisor
            .end_pipeline_cancellation_scope(&key, &cancel_token);
        self.deps
            .supervisor
            .clear_pipeline_phase(base, task_id, &phase_run_id);

        let snapshot = check_res?;
        if let Ok(latest_state) = read_task_state(base, task_id) {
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
                base_branch: latest_state.worktree.base_branch.clone(),
                dirty: Some(i.dirty),
                diff_stats: Some(i.diff_stats),
                changed_files: i.changed_files,
                code_tree_hash: i.code_tree_hash,
                behind_commits: None,
                current_base_branch_head: None,
                upstream_changed_files: None,
            });
            if let Ok(handoff_path) = task_handoff_path(base, task_id) {
                let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
                    project_root: base,
                    task: &latest_state,
                    workspace: ws.as_ref(),
                    recent_commit_subjects: None,
                    recent_commands: None,
                });
                let _ = atomic_write_file(&handoff_path, &md, AtomicWriteOptions::non_durable());
            }
        }

        let cancelled = cancel_token.is_cancelled()
            || snapshot.results.iter().any(|r| r.cancelled == Some(true));
        Ok((snapshot, cancelled))
    }

    async fn execute_compact_command(
        &self,
        base: &Path,
        task_id: &str,
        raw_text: &str,
        rest: &str,
        runner_override: Option<ModelTarget>,
        consume_queued_turn_id: Option<String>,
    ) -> MangosteenResult<(DispatchTurnKind, Option<String>)> {
        let msg_id = format!("msg-{}", hex::encode(rand::random::<[u8; 5]>()));
        let checkpoint = self
            .capture_checkpoint_safe(base, task_id, &msg_id, false)
            .await;
        let mut msg_in = AppendTaskMessageInput::new(TaskMessageRole::User, raw_text.trim());
        msg_in.id = Some(msg_id.clone());
        msg_in.slash_command = Some(SlashCommandKind::Compact);
        msg_in.checkpoint = checkpoint;
        append_task_message(base, task_id, msg_in, None).await?;

        if let Some(ref try_native) = self.deps.try_native_compact
            && let Ok(native_res) = try_native(
                base.to_path_buf(),
                task_id.to_string(),
                NativeCompactRequest {
                    raw_text: raw_text.to_string(),
                    rest: rest.to_string(),
                    user_message_id: msg_id,
                    runner_override,
                    consume_queued_turn_id,
                },
            )
            .await
            && native_res.handled
        {
            return Ok((
                native_res.kind.unwrap_or(DispatchTurnKind::Compacted),
                native_res.run_id,
            ));
        }

        self.run_deterministic_compaction(base, task_id, (!rest.is_empty()).then_some(rest))
            .await?;
        Ok((DispatchTurnKind::Compacted, None))
    }

    pub async fn run_deterministic_compaction(
        &self,
        base: &Path,
        task_id: &str,
        focus: Option<&str>,
    ) -> MangosteenResult<()> {
        let latest_state = read_task_state(base, task_id)?;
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
        let compacted = build_deterministic_compaction(&BuildDeterministicCompactionInput {
            project_root: base,
            task: &latest_state,
            focus,
            changed_files: insp.as_ref().and_then(|i| i.changed_files.as_deref()),
        });
        let updated_task = clear_task_provider_sessions(
            base,
            task_id,
            &compacted.summary,
            ClearProviderSessionsOptions {
                compacted_up_to_message_id: Some(compacted.compacted_up_to_message_id.clone()),
                compacted_files: Some(Some(compacted.compacted_files.clone())),
            },
        )
        .await?;
        self.deps
            .supervisor
            .evict_task_workers(base, task_id, Some("compact"));
        let mod_count = compacted.compacted_files.modified.len();
        let sys_note = if mod_count > 0 {
            format!(
                "上下文已收敛压缩（保留 {mod_count} 个已改文件与关键决策），下一轮将在干净会话中继续。"
            )
        } else {
            "上下文已收敛压缩，下一轮将在干净会话中基于紧凑摘要继续。".to_string()
        };
        let appended = append_task_message(
            base,
            task_id,
            AppendTaskMessageInput::new(TaskMessageRole::System, sys_note),
            None,
        )
        .await?;
        let post_compact_state = &appended.state;
        let _ = updated_task;
        let ws = insp.map(|i| WorkspaceSignalSummary {
            branch: i.branch,
            base_branch: post_compact_state.worktree.base_branch.clone(),
            dirty: Some(i.dirty),
            diff_stats: Some(i.diff_stats),
            changed_files: i.changed_files,
            code_tree_hash: i.code_tree_hash,
            behind_commits: None,
            current_base_branch_head: None,
            upstream_changed_files: None,
        });
        if let Ok(handoff_path) = task_handoff_path(base, task_id) {
            let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
                project_root: base,
                task: post_compact_state,
                workspace: ws.as_ref(),
                recent_commit_subjects: None,
                recent_commands: None,
            });
            let _ = atomic_write_file(&handoff_path, &md, AtomicWriteOptions::non_durable());
        }
        Ok(())
    }

    /// Single unified turn dispatch entry point for the Composer:
    /// handles `/ask`, `/check`, `/compact`, `/review`, `/plan`, Steer, Queue, and normal turns.
    pub async fn dispatch_task_turn(
        &self,
        root: &Path,
        task_id: &str,
        input: DispatchTurnInput,
    ) -> MangosteenResult<DispatchTurnResult> {
        let base = canonical_root(root)?;
        let state = read_task_state(&base, task_id)?;
        if state.status == TaskStatus::Closed {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidTransition,
                "任务已关闭，请先重新打开后再继续对话",
            ));
        }

        let parsed = parse_slash_command(&input.text);
        if parsed.command == Some(SlashCommandKind::Ask) {
            let Some(ref consult) = self.deps.consult_task else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Forbidden,
                    "当前节点不支持 /ask 跨模型会诊",
                ));
            };
            let res = consult(
                base,
                task_id.to_string(),
                ConsultTaskInput {
                    question: parsed.rest,
                    automation: false,
                    target: input.runner_override,
                    mentions: input.mentions,
                    attachments: input.attachments,
                },
            )
            .await?;
            return Ok(DispatchTurnResult {
                kind: DispatchTurnKind::Dispatched,
                run_id: Some(res.run_id),
                queued_id: None,
                steer_mode: None,
                checks_all_passed: None,
            });
        }

        let is_general = is_general_workspace(&base);
        if is_general && parsed.command == Some(SlashCommandKind::Check) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "通用会话未绑定代码项目，不支持 /check 命令",
            ));
        }
        if is_general && parsed.command == Some(SlashCommandKind::Review) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "通用会话未绑定代码仓库，不支持 /review 命令",
            ));
        }

        let effective_mode = if parsed.command == Some(SlashCommandKind::Plan) {
            TaskInteractionMode::Plan
        } else {
            input.mode.unwrap_or(state.mode)
        };
        let key = make_task_key(&base, task_id);

        if self.deps.supervisor.is_exclusive_op_active(&base, task_id)
            || self.deps.supervisor.is_draining(&base, task_id)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                "任务正在执行清理、回退或恢复操作，请稍后再发送",
            ));
        }

        let active_handle = self.deps.supervisor.get_active_handle(&base, task_id);
        let is_task_running = self.deps.supervisor.is_lead_busy(&base, task_id);

        // 1. Handle running task: Steer vs Queue.
        if is_task_running {
            let wants_steer =
                input.dispatch == Some(DispatchMode::Steer) && parsed.command.is_none();
            let steerable_target = active_handle.and_then(|h| {
                let g = h.lock().ok()?;
                let steerable_action = matches!(
                    g.action,
                    AgentAction::Turn | AgentAction::Heal | AgentAction::Plan
                ) && (g.action == AgentAction::Plan)
                    == (effective_mode == TaskInteractionMode::Plan);
                let steer_supported = g
                    .capabilities
                    .as_ref()
                    .is_some_and(|c| c.steer_mode != SteerMode::None);
                if steerable_action && steer_supported {
                    Some((
                        g.run_id.clone(),
                        PathBuf::from(&g.code_root),
                        g.session.clone()?,
                    ))
                } else {
                    None
                }
            });

            if wants_steer
                && let Some((active_run_id, active_code_root, session)) = steerable_target
            {
                let msg_id = format!("msg-{}", hex::encode(rand::random::<[u8; 5]>()));
                let checkpoint = self
                    .capture_checkpoint_safe(&base, task_id, &msg_id, true)
                    .await;
                let steer_text = build_steer_prompt_text(&SteerPromptInput {
                    project_root: &base,
                    code_root: Some(&active_code_root),
                    task_id,
                    text: input.text.trim(),
                    mentions: input.mentions.as_deref(),
                    attachments: input.attachments.as_deref(),
                    skill_name: input.skill_name.as_deref(),
                });
                let steer_res = session
                    .steer(SteerInput {
                        text: steer_text,
                        steer_id: format!("steer-{:x}", now_ms()),
                    })
                    .await;
                if steer_res.accepted {
                    if parsed.command != Some(SlashCommandKind::Plan)
                        && input.mode == Some(TaskInteractionMode::Auto)
                        && state.mode == TaskInteractionMode::Plan
                    {
                        let _ = update_task_meta(
                            &base,
                            task_id,
                            UpdateTaskMetaPatch {
                                mode: Some(TaskInteractionMode::Auto),
                                ..Default::default()
                            },
                            UpdateTaskMetaOptions::default(),
                        )
                        .await;
                    }
                    let mut msg_in =
                        AppendTaskMessageInput::new(TaskMessageRole::User, input.text.trim());
                    msg_in.id = Some(msg_id);
                    msg_in.mode = Some(effective_mode);
                    msg_in.attachments = input.attachments;
                    msg_in.mentions = input.mentions;
                    msg_in.paste_blocks = input.paste_blocks;
                    msg_in.paste_block_hints = input.paste_block_hints;
                    msg_in.checkpoint = checkpoint;
                    append_task_message(&base, task_id, msg_in, None).await?;
                    (self.deps.emit)(json!({
                        "type": "task.updated",
                        "root": base.to_string_lossy(),
                        "taskId": task_id,
                    }));
                    return Ok(DispatchTurnResult {
                        kind: DispatchTurnKind::Steered,
                        run_id: Some(active_run_id),
                        queued_id: None,
                        steer_mode: Some(steer_res.mode),
                        checks_all_passed: None,
                    });
                }
                if let Some(ref cp) = checkpoint
                    && let Some(ref ref_name) = cp.ref_name
                {
                    delete_worktree_snapshot_ref(&base, ref_name);
                    if cp.index_tree.is_some() {
                        delete_worktree_snapshot_ref(&base, &format!("{ref_name}-idx"));
                    }
                }
            }

            let enqueued = enqueue_turn(
                &base,
                task_id,
                EnqueueTurnInput {
                    text: input.text.trim().to_string(),
                    mode: effective_mode,
                    attachments: input.attachments,
                    mentions: input.mentions,
                    paste_blocks: input.paste_blocks,
                    paste_block_hints: input.paste_block_hints,
                    runner_override: input.runner_override,
                    slash_command: parsed.command,
                    skill_name: input.skill_name,
                },
            )
            .await?;
            (self.deps.emit)(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": task_id,
            }));
            if !self.deps.supervisor.is_lead_busy(&base, task_id) {
                let this = self.clone();
                let b = base.clone();
                let tid = task_id.to_string();
                tokio::spawn(async move {
                    this.drain_next_queued_turn(&b, &tid).await;
                });
            }
            return Ok(DispatchTurnResult {
                kind: DispatchTurnKind::Queued,
                run_id: None,
                queued_id: Some(enqueued.queued.id),
                steer_mode: None,
                checks_all_passed: None,
            });
        }

        // Reserve the task across ALL execution kinds (including synchronous /check and /compact).
        self.deps.supervisor.add_pending_start(&key);
        let mut launched_run_id: Option<String> = None;
        let mut check_cancelled = false;

        let dispatch_res: MangosteenResult<DispatchTurnResult> = async {
            // 2. Immediate non-LLM slash command: /check
            if parsed.command == Some(SlashCommandKind::Check) {
                let (snapshot, cancelled) = self
                    .execute_check_command(&base, task_id, &input.text)
                    .await?;
                check_cancelled = cancelled;
                (self.deps.emit)(json!({
                    "type": "task.updated",
                    "root": base.to_string_lossy(),
                    "taskId": task_id,
                }));
                return Ok(DispatchTurnResult {
                    kind: DispatchTurnKind::Checks,
                    run_id: None,
                    queued_id: None,
                    steer_mode: None,
                    checks_all_passed: Some(snapshot.all_passed),
                });
            }

            // 3. Layered context compaction: /compact [focus]
            if parsed.command == Some(SlashCommandKind::Compact) {
                let (kind, rid) = self
                    .execute_compact_command(
                        &base,
                        task_id,
                        &input.text,
                        &parsed.rest,
                        input.runner_override,
                        None,
                    )
                    .await?;
                (self.deps.emit)(json!({
                    "type": "task.updated",
                    "root": base.to_string_lossy(),
                    "taskId": task_id,
                }));
                if kind == DispatchTurnKind::Dispatched
                    && let Some(run_id) = rid
                {
                    launched_run_id = Some(run_id.clone());
                    return Ok(DispatchTurnResult {
                        kind: DispatchTurnKind::Dispatched,
                        run_id: Some(run_id),
                        queued_id: None,
                        steer_mode: None,
                        checks_all_passed: None,
                    });
                }
                return Ok(DispatchTurnResult {
                    kind: DispatchTurnKind::Compacted,
                    run_id: None,
                    queued_id: None,
                    steer_mode: None,
                    checks_all_passed: None,
                });
            }

            // 4. Explicit /review slash command
            if parsed.command == Some(SlashCommandKind::Review) {
                let msg_id = format!("msg-{}", hex::encode(rand::random::<[u8; 5]>()));
                let checkpoint = self
                    .capture_checkpoint_safe(&base, task_id, &msg_id, false)
                    .await;
                let prior_last_run_id = read_task_state(&base, task_id)?
                    .runs
                    .last()
                    .map(|r| r.id.clone());
                let mut msg_in =
                    AppendTaskMessageInput::new(TaskMessageRole::User, input.text.trim());
                msg_in.id = Some(msg_id.clone());
                msg_in.slash_command = Some(SlashCommandKind::Review);
                msg_in.checkpoint = checkpoint.clone();
                append_task_message(&base, task_id, msg_in, None).await?;

                match (self.deps.start_run)(StartRunOptions {
                    root: base.clone(),
                    task_id: task_id.to_string(),
                    action: AgentAction::Review,
                    dispatch_reason: RunDispatchReason::SlashReview,
                    user_text: parsed.rest,
                    consultation_question: None,
                    automation: false,
                    mode: None,
                    attachments: None,
                    mentions: None,
                    skill_name: None,
                    runner_override: input.runner_override,
                    user_message_id: Some(msg_id.clone()),
                    retry: None,
                    force_fresh_handoff: false,
                    force_native_compact: false,
                    retried_transient_handshake: false,
                    parent_run_id: None,
                    summarize_token: None,
                    summary_signal: None,
                    consume_queued_turn_id: None,
                })
                .await
                {
                    Ok(rid) => {
                        launched_run_id = Some(rid.clone());
                        return Ok(DispatchTurnResult {
                            kind: DispatchTurnKind::Dispatched,
                            run_id: Some(rid),
                            queued_id: None,
                            steer_mode: None,
                            checks_all_passed: None,
                        });
                    }
                    Err(err) => {
                        let cur_last = read_task_state(&base, task_id)
                            .ok()
                            .and_then(|s| s.runs.last().map(|r| r.id.clone()));
                        if cur_last == prior_last_run_id {
                            let _ = remove_task_message(&base, task_id, &msg_id).await;
                            if let Some(ref cp) = checkpoint
                                && let Some(ref ref_name) = cp.ref_name
                            {
                                delete_worktree_snapshot_ref(&base, ref_name);
                                if cp.index_tree.is_some() {
                                    delete_worktree_snapshot_ref(&base, &format!("{ref_name}-idx"));
                                }
                            }
                            (self.deps.emit)(json!({
                                "type": "task.updated",
                                "root": base.to_string_lossy(),
                                "taskId": task_id,
                            }));
                        }
                        return Err(err);
                    }
                }
            }

            // 5. Normal conversational turn or /plan turn.
            if parsed.command != Some(SlashCommandKind::Plan)
                && input.mode == Some(TaskInteractionMode::Auto)
                && state.mode == TaskInteractionMode::Plan
            {
                let _ = update_task_meta(
                    &base,
                    task_id,
                    UpdateTaskMetaPatch {
                        mode: Some(TaskInteractionMode::Auto),
                        ..Default::default()
                    },
                    UpdateTaskMetaOptions::default(),
                )
                .await;
            }
            let msg_id = format!("msg-{}", hex::encode(rand::random::<[u8; 5]>()));
            let checkpoint = self
                .capture_checkpoint_safe(&base, task_id, &msg_id, false)
                .await;
            let prior_last_run_id = read_task_state(&base, task_id)?
                .runs
                .last()
                .map(|r| r.id.clone());

            let mut msg_in = AppendTaskMessageInput::new(TaskMessageRole::User, input.text.trim());
            msg_in.id = Some(msg_id.clone());
            msg_in.mode = Some(effective_mode);
            msg_in.attachments = input.attachments.clone();
            msg_in.mentions = input.mentions.clone();
            msg_in.paste_blocks = input.paste_blocks;
            msg_in.paste_block_hints = input.paste_block_hints;
            msg_in.slash_command = parsed.command;
            msg_in.skill_name = input.skill_name.clone();
            msg_in.checkpoint = checkpoint.clone();

            let appended = append_task_message(&base, task_id, msg_in, None).await?;
            let user_msg_id = appended.message.id;
            (self.deps.emit)(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": task_id,
            }));

            let prompt_user_text = if parsed.command == Some(SlashCommandKind::Plan) {
                if !parsed.rest.is_empty() {
                    parsed.rest
                } else {
                    build_default_plan_prompt(is_general, &state.messages)
                }
            } else {
                input.text.trim().to_string()
            };

            match (self.deps.start_run)(StartRunOptions {
                root: base.clone(),
                task_id: task_id.to_string(),
                action: if effective_mode == TaskInteractionMode::Plan {
                    AgentAction::Plan
                } else {
                    AgentAction::Turn
                },
                dispatch_reason: if parsed.command == Some(SlashCommandKind::Plan) {
                    RunDispatchReason::SlashPlan
                } else {
                    RunDispatchReason::User
                },
                user_text: prompt_user_text,
                consultation_question: None,
                automation: false,
                mode: Some(effective_mode),
                attachments: input.attachments,
                mentions: input.mentions,
                skill_name: input.skill_name,
                runner_override: input.runner_override,
                user_message_id: Some(user_msg_id.clone()),
                retry: None,
                force_fresh_handoff: false,
                force_native_compact: false,
                retried_transient_handshake: false,
                parent_run_id: None,
                summarize_token: None,
                summary_signal: None,
                consume_queued_turn_id: None,
            })
            .await
            {
                Ok(rid) => {
                    launched_run_id = Some(rid.clone());
                    Ok(DispatchTurnResult {
                        kind: DispatchTurnKind::Dispatched,
                        run_id: Some(rid),
                        queued_id: None,
                        steer_mode: None,
                        checks_all_passed: None,
                    })
                }
                Err(err) => {
                    let cur_last = read_task_state(&base, task_id)
                        .ok()
                        .and_then(|s| s.runs.last().map(|r| r.id.clone()));
                    if cur_last == prior_last_run_id {
                        let _ = remove_task_message(&base, task_id, &user_msg_id).await;
                        if let Some(ref cp) = checkpoint
                            && let Some(ref ref_name) = cp.ref_name
                        {
                            delete_worktree_snapshot_ref(&base, ref_name);
                            if cp.index_tree.is_some() {
                                delete_worktree_snapshot_ref(&base, &format!("{ref_name}-idx"));
                            }
                        }
                        (self.deps.emit)(json!({
                            "type": "task.updated",
                            "root": base.to_string_lossy(),
                            "taskId": task_id,
                        }));
                    }
                    Err(err)
                }
            }
        }
        .await;

        self.deps.supervisor.remove_pending_start(&key);
        if launched_run_id.is_none() && !check_cancelled {
            self.drain_next_queued_turn(&base, task_id).await;
        }
        dispatch_res
    }

    /// Peek-then-ack drainer:
    /// - Loops across synchronous non-LLM commands (`/check`, `/compact`) so subsequent queued turns never stall.
    /// - Only removes a queued turn after its command completes or its async run launches.
    pub async fn drain_next_queued_turn(&self, root: &Path, task_id: &str) {
        let Ok(base) = canonical_root(root) else {
            return;
        };
        let key = make_task_key(&base, task_id);
        {
            let mut st = self.drain_state.lock().unwrap_or_else(|e| e.into_inner());
            if st.draining_tasks.contains(&key) {
                st.drain_again_tasks.insert(key);
                return;
            }
            st.draining_tasks.insert(key.clone());
        }

        loop {
            {
                let mut st = self.drain_state.lock().unwrap_or_else(|e| e.into_inner());
                st.drain_again_tasks.remove(&key);
            }
            self.drain_next_queued_turn_once(&base, task_id, &key).await;
            let should_repeat = {
                let st = self.drain_state.lock().unwrap_or_else(|e| e.into_inner());
                st.drain_again_tasks.contains(&key)
                    && !self.deps.supervisor.is_lead_busy(&base, task_id)
            };
            if !should_repeat {
                break;
            }
        }

        let mut st = self.drain_state.lock().unwrap_or_else(|e| e.into_inner());
        st.drain_again_tasks.remove(&key);
        st.draining_tasks.remove(&key);
    }

    async fn drain_next_queued_turn_once(&self, base: &Path, task_id: &str, key: &str) {
        while !self.deps.supervisor.is_lead_busy(base, task_id) {
            let base_peek = base.to_path_buf();
            let tid_peek = task_id.to_string();
            let Ok(peeked) =
                with_project_write_lock(
                    base,
                    || async move { peek_queued_turn(&base_peek, &tid_peek) },
                )
                .await
            else {
                return;
            };

            if self.deps.supervisor.is_lead_busy(base, task_id) {
                return;
            }
            if peeked.status == TaskStatus::Closed {
                return;
            }
            let Some(next_turn) = peeked.turn else {
                return;
            };

            let parsed = parse_slash_command(&next_turn.text);
            let is_general = is_general_workspace(base);
            let effective_mode = if parsed.command == Some(SlashCommandKind::Plan) {
                TaskInteractionMode::Plan
            } else {
                next_turn.mode
            };

            self.deps.supervisor.add_pending_start(key);
            let mut appended_user_msg_id: Option<String> = None;
            let mut captured_checkpoint_ref: Option<String> = None;

            enum StepOutcome {
                Continue,
                Stop,
            }

            let step_res: MangosteenResult<StepOutcome> = async {
                if is_general
                    && matches!(
                        parsed.command,
                        Some(SlashCommandKind::Check | SlashCommandKind::Review)
                    )
                {
                    let _ = remove_queued_turn(base, task_id, &next_turn.id).await;
                    (self.deps.emit)(json!({
                        "type": "task.updated",
                        "root": base.to_string_lossy(),
                        "taskId": task_id,
                    }));
                    return Ok(StepOutcome::Continue);
                }

                if parsed.command == Some(SlashCommandKind::Check) {
                    let (_, cancelled) = self
                        .execute_check_command(base, task_id, &next_turn.text)
                        .await?;
                    let _ = remove_queued_turn(base, task_id, &next_turn.id).await;
                    (self.deps.emit)(json!({
                        "type": "task.updated",
                        "root": base.to_string_lossy(),
                        "taskId": task_id,
                    }));
                    return Ok(if cancelled {
                        StepOutcome::Stop
                    } else {
                        StepOutcome::Continue
                    });
                }

                if parsed.command == Some(SlashCommandKind::Compact) {
                    let (kind, _) = self
                        .execute_compact_command(
                            base,
                            task_id,
                            &next_turn.text,
                            &parsed.rest,
                            next_turn.runner_override.clone(),
                            Some(next_turn.id.clone()),
                        )
                        .await?;
                    if kind == DispatchTurnKind::Dispatched {
                        (self.deps.emit)(json!({
                            "type": "task.updated",
                            "root": base.to_string_lossy(),
                            "taskId": task_id,
                        }));
                        return Ok(StepOutcome::Stop);
                    }
                    let _ = remove_queued_turn(base, task_id, &next_turn.id).await;
                    (self.deps.emit)(json!({
                        "type": "task.updated",
                        "root": base.to_string_lossy(),
                        "taskId": task_id,
                    }));
                    return Ok(StepOutcome::Continue);
                }

                if parsed.command == Some(SlashCommandKind::Review) {
                    let msg_id = format!("msg-{}", hex::encode(rand::random::<[u8; 5]>()));
                    let checkpoint = self
                        .capture_checkpoint_safe(base, task_id, &msg_id, false)
                        .await;
                    captured_checkpoint_ref = checkpoint.as_ref().and_then(|c| c.ref_name.clone());
                    let mut msg_in =
                        AppendTaskMessageInput::new(TaskMessageRole::User, next_turn.text.trim());
                    msg_in.id = Some(msg_id);
                    msg_in.slash_command = Some(SlashCommandKind::Review);
                    msg_in.checkpoint = checkpoint;
                    let appended = append_task_message(base, task_id, msg_in, None).await?;
                    appended_user_msg_id = Some(appended.message.id.clone());

                    (self.deps.start_run)(StartRunOptions {
                        root: base.to_path_buf(),
                        task_id: task_id.to_string(),
                        action: AgentAction::Review,
                        dispatch_reason: RunDispatchReason::SlashReview,
                        user_text: parsed.rest,
                        consultation_question: None,
                        automation: false,
                        mode: None,
                        attachments: None,
                        mentions: None,
                        skill_name: None,
                        runner_override: next_turn.runner_override,
                        user_message_id: Some(appended.message.id),
                        retry: None,
                        force_fresh_handoff: false,
                        force_native_compact: false,
                        retried_transient_handshake: false,
                        parent_run_id: None,
                        summarize_token: None,
                        summary_signal: None,
                        consume_queued_turn_id: Some(next_turn.id),
                    })
                    .await?;
                    (self.deps.emit)(json!({
                        "type": "task.updated",
                        "root": base.to_string_lossy(),
                        "taskId": task_id,
                    }));
                    return Ok(StepOutcome::Stop);
                }

                if parsed.command != Some(SlashCommandKind::Plan)
                    && next_turn.mode == TaskInteractionMode::Auto
                    && peeked.mode == TaskInteractionMode::Plan
                {
                    let _ = update_task_meta(
                        base,
                        task_id,
                        UpdateTaskMetaPatch {
                            mode: Some(TaskInteractionMode::Auto),
                            ..Default::default()
                        },
                        UpdateTaskMetaOptions::default(),
                    )
                    .await;
                }
                let msg_id = format!("msg-{}", hex::encode(rand::random::<[u8; 5]>()));
                let checkpoint = self
                    .capture_checkpoint_safe(base, task_id, &msg_id, false)
                    .await;
                captured_checkpoint_ref = checkpoint.as_ref().and_then(|c| c.ref_name.clone());
                let mut msg_in =
                    AppendTaskMessageInput::new(TaskMessageRole::User, next_turn.text.trim());
                msg_in.id = Some(msg_id);
                msg_in.mode = Some(effective_mode);
                msg_in.attachments = next_turn.attachments.clone();
                msg_in.mentions = next_turn.mentions.clone();
                msg_in.paste_blocks = next_turn.paste_blocks;
                msg_in.slash_command = parsed.command;
                msg_in.skill_name = next_turn.skill_name.clone();
                msg_in.checkpoint = checkpoint;
                let appended = append_task_message(base, task_id, msg_in, None).await?;
                appended_user_msg_id = Some(appended.message.id.clone());

                let user_text = if parsed.command == Some(SlashCommandKind::Plan) {
                    if !parsed.rest.is_empty() {
                        parsed.rest
                    } else {
                        let msgs = read_task_state(base, task_id)
                            .map(|s| s.messages)
                            .unwrap_or_default();
                        build_default_plan_prompt(is_general, &msgs)
                    }
                } else {
                    next_turn.text.trim().to_string()
                };

                (self.deps.start_run)(StartRunOptions {
                    root: base.to_path_buf(),
                    task_id: task_id.to_string(),
                    action: if effective_mode == TaskInteractionMode::Plan {
                        AgentAction::Plan
                    } else {
                        AgentAction::Turn
                    },
                    dispatch_reason: if parsed.command == Some(SlashCommandKind::Plan) {
                        RunDispatchReason::SlashPlan
                    } else {
                        RunDispatchReason::User
                    },
                    user_text,
                    consultation_question: None,
                    automation: false,
                    mode: Some(effective_mode),
                    attachments: next_turn.attachments,
                    mentions: next_turn.mentions,
                    skill_name: next_turn.skill_name,
                    runner_override: next_turn.runner_override,
                    user_message_id: Some(appended.message.id),
                    retry: None,
                    force_fresh_handoff: false,
                    force_native_compact: false,
                    retried_transient_handshake: false,
                    parent_run_id: None,
                    summarize_token: None,
                    summary_signal: None,
                    consume_queued_turn_id: Some(next_turn.id),
                })
                .await?;
                (self.deps.emit)(json!({
                    "type": "task.updated",
                    "root": base.to_string_lossy(),
                    "taskId": task_id,
                }));
                Ok(StepOutcome::Stop)
            }
            .await;

            self.deps.supervisor.remove_pending_start(key);

            match step_res {
                Ok(StepOutcome::Continue) => continue,
                Ok(StepOutcome::Stop) => return,
                Err(err) => {
                    if let Some(ref mid) = appended_user_msg_id {
                        let _ = remove_task_message(base, task_id, mid).await;
                    }
                    if let Some(ref ref_name) = captured_checkpoint_ref {
                        delete_worktree_snapshot_ref(base, ref_name);
                        delete_worktree_snapshot_ref(base, &format!("{ref_name}-idx"));
                    }
                    let _ = update_task_meta(
                        base,
                        task_id,
                        UpdateTaskMetaPatch {
                            attention_reason: Some(Some(format!(
                                "排队消息启动失败（已保留在队列中）：{}",
                                err.message
                            ))),
                            ..Default::default()
                        },
                        UpdateTaskMetaOptions::default(),
                    )
                    .await;
                    (self.deps.emit)(json!({
                        "type": "task.updated",
                        "root": base.to_string_lossy(),
                        "taskId": task_id,
                    }));
                    return;
                }
            }
        }
    }
}
