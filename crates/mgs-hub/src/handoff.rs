//! Task handoff / fork orchestration: read-only preview, git snapshot/branch carrying,
//! new 0%-context task creation, reverse provenance linking, and optional Turn 1 dispatch.
//!
//! Mirrors `src/hub/handoff.ts`.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_core::code_lock::{CodeRootLockMode, CodeRootLockOwner, with_code_root_lock};
use mgs_core::engine::{
    AppendTaskMessageInput, CleanupTaskWorktreeOptions, CreateTaskInput, CreateTaskWorktreeInput,
    CreateTaskWorktreeOptions, GetTaskOptions, InspectTaskWorktreeOptions,
    ResolveTaskCodeRootOptions, RuntimeTaskSignals, TaskMutationOutput,
    TaskPromotionCloseSkippedReason, append_task_message, apply_snapshot_tree_to_worktree,
    cleanup_task_worktree, create_task, create_task_worktree, delete_task, get_task,
    inspect_task_worktree, is_general_workspace, mutate_task, read_project_meta_or_null,
    read_task_plan_markdown, read_task_state, record_task_handoff_link, resolve_task_code_root,
    save_task_plan, task_handoff_path,
};
use mgs_core::fs::{AtomicWriteOptions, atomic_write_file, canonical_root};
use mgs_core::task_engine::{RecordTaskHandoffLinkInput, RecordTaskHandoffLinkResult};
use mgs_core::validate::{
    DeriveTitleOptions, clip_head_tail_utf8, derive_title_from_prompt, normalize_title,
    sanitize_output,
};
use mgs_git::{
    CaptureWorkingTreeOptions, SnapshotOptions, capture_working_tree_tree_oid,
    observe_git_snapshot, read_current_git_branch, rev_parse_commit,
};
use mgs_protocol::{
    BranchRefSource, MangosteenError, MangosteenErrorCode, MangosteenResult, ModelTarget,
    TaskBranchMode, TaskDetail, TaskDiffStats, TaskHandoffOrigin, TaskHandoffOriginMode,
    TaskInteractionMode, TaskMessageRole, TaskStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::context_brief::{
    BuildTaskHandoffBriefInput, WorkspaceSignalSummary, build_task_handoff_brief,
};

pub const MAX_USER_HANDOFF_BRIEF_BYTES: usize = 16_000;

fn now_millis_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub type BoxHandoffFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type BoxExclusiveTaskOp =
    Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send>> + Send>;

#[derive(Debug, Clone)]
pub struct HandoffDispatchTurnInput {
    pub text: String,
    pub mode: TaskInteractionMode,
    pub runner_override: Option<ModelTarget>,
    pub dispatch: String,
}

/// Decoupled bridge for `HubExecutor` methods needed by task handoff, avoiding any
/// circular dependency with Wave 2 `crate::executor`.
pub trait HandoffExecutorBridge: Send + Sync {
    fn dispatch_task_turn<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        input: HandoffDispatchTurnInput,
    ) -> BoxHandoffFuture<'a, MangosteenResult<Value>>;

    fn get_runtime_signals_for_root(&self, root: &Path) -> HashMap<String, RuntimeTaskSignals>;

    fn is_task_busy(&self, _root: &Path, _task_id: &str) -> bool {
        false
    }

    fn supports_exclusive_task_lock(&self) -> bool {
        false
    }

    fn with_exclusive_task_lock<'a>(
        &'a self,
        _root: &'a Path,
        _task_id: &'a str,
        _busy_message: &'a str,
        op: BoxExclusiveTaskOp,
    ) -> BoxHandoffFuture<'a, MangosteenResult<()>> {
        Box::pin(async move { op().await })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskHandoffPreview {
    pub source_task_id: String,
    pub source_task_title: String,
    pub suggested_title: String,
    pub brief_markdown: String,
    pub source_branch: Option<String>,
    pub base_branch: Option<String>,
    pub is_git_repo: bool,
    pub is_general: bool,
    pub is_dirty: bool,
    pub can_carry_current_branch: bool,
    pub can_carry_current_state: bool,
    pub has_plan: bool,
    pub diff_stats: TaskDiffStats,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffCloseSkippedReason {
    Running,
    QueuedTurns,
    StaleRevision,
    SizeLimit,
    Dirty,
}

impl From<TaskPromotionCloseSkippedReason> for HandoffCloseSkippedReason {
    fn from(reason: TaskPromotionCloseSkippedReason) -> Self {
        match reason {
            TaskPromotionCloseSkippedReason::Running => Self::Running,
            TaskPromotionCloseSkippedReason::QueuedTurns => Self::QueuedTurns,
            TaskPromotionCloseSkippedReason::StaleRevision => Self::StaleRevision,
            TaskPromotionCloseSkippedReason::SizeLimit => Self::SizeLimit,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CreateHandedOffTaskInput {
    pub project_root: PathBuf,
    pub source_task_id: String,
    pub title: Option<String>,
    pub goal: Option<String>,
    pub brief_markdown: Option<String>,
    pub origin_mode: Option<TaskHandoffOriginMode>,
    pub copy_plan: Option<bool>,
    pub close_source: Option<bool>,
    pub initial_prompt: Option<String>,
    pub runner_override: Option<ModelTarget>,
}

pub type OnHandoffSourceUpdatedFn<'a> = &'a (dyn Fn(&Path, &str) + Send + Sync);
pub type OnHandoffTargetCreatedFn<'a> = &'a (dyn Fn(&Path, &str) + Send + Sync);

pub struct CreateHandedOffTaskDeps<'a> {
    pub executor: &'a dyn HandoffExecutorBridge,
    pub on_source_updated: Option<OnHandoffSourceUpdatedFn<'a>>,
    pub on_target_created: Option<OnHandoffTargetCreatedFn<'a>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateHandedOffTaskResult {
    pub detail: TaskDetail,
    pub copied_plan: bool,
    pub origin_mode: TaskHandoffOriginMode,
    pub source_closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_close_skipped_reason: Option<HandoffCloseSkippedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_update_error: Option<String>,
    pub dispatch: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_error: Option<String>,
}

fn build_suggested_handoff_title(
    source_title: &str,
    goal: Option<&str>,
) -> MangosteenResult<String> {
    let base_fallback = if source_title.ends_with("（续）") {
        source_title.to_string()
    } else {
        format!("{source_title}（续）")
    };
    if let Some(clean_goal) = goal.map(str::trim).filter(|s| !s.is_empty()) {
        let derive_opts = DeriveTitleOptions {
            fallback: Some(base_fallback),
            ..Default::default()
        };
        let derived = derive_title_from_prompt(clean_goal, Some(&derive_opts));
        return normalize_title(&derived);
    }
    normalize_title(&base_fallback)
}

const fn format_origin_mode_label(
    origin_mode: TaskHandoffOriginMode,
    is_git_repo: bool,
) -> &'static str {
    if !is_git_repo {
        return "非 Git 工作区";
    }
    match origin_mode {
        TaskHandoffOriginMode::CurrentState => "携带未提交改动",
        TaskHandoffOriginMode::CurrentBranch => "基于当前任务分支",
        TaskHandoffOriginMode::Base => "基于基线分支",
    }
}

/// Generates a read-only, deterministic preview for handing off / forking an existing task
/// into a fresh 0%-context task without mutating disk or Git state.
pub async fn preview_task_handoff(
    root: &Path,
    task_id: &str,
    goal: Option<&str>,
) -> MangosteenResult<TaskHandoffPreview> {
    let base = canonical_root(root)?;
    let source_task = read_task_state(&base, task_id)?;
    let general = is_general_workspace(&base);
    let insp = inspect_task_worktree(&base, task_id, InspectTaskWorktreeOptions::default())
        .await
        .ok();
    let is_git_repo = !general && insp.as_ref().is_some_and(|i| i.is_git_repo);
    let source_branch = insp
        .as_ref()
        .and_then(|i| i.branch.clone())
        .or_else(|| source_task.worktree.branch.clone());
    let base_branch = source_task.worktree.base_branch.clone();
    let is_dirty = is_git_repo && insp.as_ref().is_some_and(|i| i.dirty);
    let has_local_source_branch = if is_git_repo && let Some(ref br) = source_branch {
        rev_parse_commit(&base, &format!("refs/heads/{br}"))
            .await
            .is_some()
    } else {
        false
    };
    let src_code_root = match insp.as_ref() {
        Some(i) => PathBuf::from(&i.code_root),
        None => resolve_task_code_root(
            &base,
            &source_task.worktree,
            Some(&source_task.id),
            ResolveTaskCodeRootOptions::default(),
        )?,
    };
    let can_carry_current_state = is_git_repo && is_dirty && src_code_root.exists();
    let has_plan = read_task_plan_markdown(&base, task_id)?.is_some_and(|md| !md.trim().is_empty());

    let ws_summary = insp.as_ref().map(|i| WorkspaceSignalSummary {
        branch: source_branch.clone(),
        base_branch: base_branch.clone(),
        diff_stats: Some(i.diff_stats),
        changed_files: i.changed_files.clone(),
        code_tree_hash: i.code_tree_hash.clone(),
        behind_commits: Some(i.behind_commits),
        current_base_branch_head: i.current_base_branch_head.clone(),
        upstream_changed_files: None,
        dirty: Some(i.dirty),
    });

    let brief_markdown = build_task_handoff_brief(&BuildTaskHandoffBriefInput {
        project_root: &base,
        task: &source_task,
        goal,
        workspace: ws_summary.as_ref(),
    });

    Ok(TaskHandoffPreview {
        source_task_id: source_task.id,
        source_task_title: source_task.title.clone(),
        suggested_title: build_suggested_handoff_title(&source_task.title, goal)?,
        brief_markdown,
        source_branch,
        base_branch,
        is_git_repo,
        is_general: general,
        is_dirty,
        can_carry_current_branch: has_local_source_branch,
        can_carry_current_state,
        has_plan,
        diff_stats: insp.map(|i| i.diff_stats).unwrap_or_default(),
    })
}

/// Forks / hands off a task into a brand-new 0%-context task (`providerSessions: {}`),
/// supporting `base` / `current_branch` / `current_state` Git origins, non-Git & general workspace
/// fallbacks, editable 1-page brief, optional `plan.md` copy, best-effort reverse provenance link,
/// and optional immediate Turn 1 dispatch.
pub async fn create_handed_off_task(
    input: CreateHandedOffTaskInput,
    deps: CreateHandedOffTaskDeps<'_>,
) -> MangosteenResult<CreateHandedOffTaskResult> {
    let base = canonical_root(&input.project_root)?;
    let source_task = read_task_state(&base, &input.source_task_id)?;
    let general = is_general_workspace(&base);
    let requested_origin_mode = input.origin_mode.unwrap_or(TaskHandoffOriginMode::Base);

    let project_meta = read_project_meta_or_null(&base)?;
    let source_insp = inspect_task_worktree(
        &base,
        &source_task.id,
        InspectTaskWorktreeOptions::default(),
    )
    .await
    .ok();
    let is_git_repo = !general && source_insp.as_ref().is_some_and(|i| i.is_git_repo);
    let worktree_enabled = is_git_repo
        && project_meta
            .as_ref()
            .and_then(|m| m.worktree.as_ref())
            .and_then(|w| w.enabled)
            != Some(false);
    let source_branch = source_insp
        .as_ref()
        .and_then(|i| i.branch.clone())
        .or_else(|| source_task.worktree.branch.clone());
    let src_code_root = match source_insp.as_ref() {
        Some(i) => PathBuf::from(&i.code_root),
        None => resolve_task_code_root(
            &base,
            &source_task.worktree,
            Some(&source_task.id),
            ResolveTaskCodeRootOptions::default(),
        )?,
    };
    let has_local_source_branch = if is_git_repo && let Some(ref br) = source_branch {
        rev_parse_commit(&base, &format!("refs/heads/{br}"))
            .await
            .is_some()
    } else {
        false
    };

    // Resolve effective originMode and capture any read-locked snapshot before creating the new task.
    let mut effective_origin_mode = if worktree_enabled {
        requested_origin_mode
    } else {
        TaskHandoffOriginMode::Base
    };
    let mut captured_src_head: Option<String> = None;
    let mut captured_snapshot_oid: Option<String> = None;

    if worktree_enabled
        && effective_origin_mode == TaskHandoffOriginMode::CurrentBranch
        && !has_local_source_branch
    {
        effective_origin_mode = TaskHandoffOriginMode::Base;
    } else if worktree_enabled && effective_origin_mode == TaskHandoffOriginMode::CurrentState {
        if !src_code_root.exists() {
            effective_origin_mode = if has_local_source_branch {
                TaskHandoffOriginMode::CurrentBranch
            } else {
                TaskHandoffOriginMode::Base
            };
        } else {
            let src_root_clone = src_code_root.clone();
            let (head, snapshot_oid) = with_code_root_lock(
                &src_code_root,
                CodeRootLockMode::Read,
                CodeRootLockOwner {
                    kind: "worktree:handoff_snapshot".to_string(),
                    task_id: Some(source_task.id.clone()),
                    run_id: None,
                },
                None,
                move |_lease| async move {
                    let head =
                        rev_parse_commit(&src_root_clone, "HEAD")
                            .await
                            .ok_or_else(|| {
                                MangosteenError::new(
                                    MangosteenErrorCode::ExecutionFailed,
                                    "无法读取源工作区 HEAD，无法携带当前改动",
                                )
                            })?;
                    let snap = observe_git_snapshot(
                        &src_root_clone,
                        SnapshotOptions {
                            bypass_coalesce: true,
                        },
                    )
                    .await?;
                    let mut snap_oid: Option<String> = None;
                    if snap.as_ref().is_some_and(|s| s.dirty) {
                        let oid = capture_working_tree_tree_oid(
                            &src_root_clone,
                            &head,
                            CaptureWorkingTreeOptions {
                                strict: true,
                                strip_excluded_dirs: false,
                            },
                        )
                        .await?;
                        if !oid.is_empty() && oid != head {
                            snap_oid = Some(oid);
                        }
                    }
                    Ok((head, snap_oid))
                },
            )
            .await?;
            captured_src_head = Some(head);
            captured_snapshot_oid = snapshot_oid;
        }
    }

    let ws_summary = source_insp.as_ref().map(|i| WorkspaceSignalSummary {
        branch: source_branch.clone(),
        base_branch: source_task.worktree.base_branch.clone(),
        diff_stats: Some(i.diff_stats),
        changed_files: i.changed_files.clone(),
        code_tree_hash: i.code_tree_hash.clone(),
        behind_commits: Some(i.behind_commits),
        current_base_branch_head: i.current_base_branch_head.clone(),
        upstream_changed_files: None,
        dirty: Some(i.dirty),
    });

    let raw_brief = match input
        .brief_markdown
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(custom) => {
            let sanitized = sanitize_output(custom, usize::MAX).text;
            clip_head_tail_utf8(
                &sanitized,
                MAX_USER_HANDOFF_BRIEF_BYTES - 1_200,
                1_000,
                true,
            )
            .text
        }
        None => build_task_handoff_brief(&BuildTaskHandoffBriefInput {
            project_root: &base,
            task: &source_task,
            goal: input.goal.as_deref(),
            workspace: ws_summary.as_ref(),
        }),
    };

    let resolved_title = match input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(t) => normalize_title(t)?,
        None => build_suggested_handoff_title(&source_task.title, input.goal.as_deref())?,
    };

    let mut main_dir_branch: Option<String> = None;
    let mut main_dir_head: Option<String> = None;
    if !general && !worktree_enabled && is_git_repo {
        main_dir_branch = read_current_git_branch(&base).await?;
        main_dir_head = rev_parse_commit(&base, "HEAD").await;
    }

    let handed_off_at = now_millis_i64();
    let created = create_task(
        &base,
        CreateTaskInput {
            title: Some(resolved_title.clone()),
            mode: Some(TaskInteractionMode::Auto),
            worktree: Some(if general {
                CreateTaskWorktreeInput {
                    enabled: Some(false),
                    branch_mode: Some(TaskBranchMode::MainDir),
                    branch_owned: Some(false),
                    ..Default::default()
                }
            } else if worktree_enabled {
                CreateTaskWorktreeInput {
                    enabled: Some(true),
                    branch_mode: Some(TaskBranchMode::Spawn),
                    branch_owned: Some(true),
                    ..Default::default()
                }
            } else {
                CreateTaskWorktreeInput {
                    enabled: Some(false),
                    branch_mode: Some(TaskBranchMode::MainDir),
                    branch_owned: Some(false),
                    branch: main_dir_branch,
                    base_branch: None,
                    base_head: main_dir_head,
                    ..Default::default()
                }
            }),
            ..Default::default()
        },
    )
    .await?;

    let mut copied_plan = false;
    let setup_result: MangosteenResult<()> = async {
        if worktree_enabled {
            if effective_origin_mode == TaskHandoffOriginMode::CurrentState
                && let Some(ref src_head) = captured_src_head
            {
                let wt_state = create_task_worktree(
                    &base,
                    &created.id,
                    CreateTaskWorktreeOptions {
                        branch_mode: Some(TaskBranchMode::Spawn),
                        base_branch: source_branch
                            .clone()
                            .or_else(|| source_task.worktree.base_branch.clone()),
                        base_ref: Some(src_head.clone()),
                        ..Default::default()
                    },
                )
                .await?;
                if let (Some(snap_oid), Some(wt_path)) =
                    (captured_snapshot_oid.as_deref(), wt_state.path.as_deref())
                {
                    apply_snapshot_tree_to_worktree(
                        Path::new(wt_path),
                        snap_oid,
                        Some(&created.id),
                    )
                    .await?;
                }
            } else if effective_origin_mode == TaskHandoffOriginMode::CurrentBranch
                && let Some(ref src_br) = source_branch
            {
                create_task_worktree(
                    &base,
                    &created.id,
                    CreateTaskWorktreeOptions {
                        branch_mode: Some(TaskBranchMode::Spawn),
                        branch: Some(src_br.clone()),
                        branch_source: Some(BranchRefSource::Local),
                        base_branch: Some(src_br.clone()),
                        ..Default::default()
                    },
                )
                .await?;
            } else {
                create_task_worktree(
                    &base,
                    &created.id,
                    CreateTaskWorktreeOptions {
                        branch_mode: Some(TaskBranchMode::Spawn),
                        base_branch: source_task.worktree.base_branch.clone(),
                        base_ref: source_task.worktree.base_ref.clone(),
                        ..Default::default()
                    },
                )
                .await?;
            }
        }

        if input.copy_plan != Some(false)
            && let Some(source_plan) = read_task_plan_markdown(&base, &source_task.id)?
            && !source_plan.trim().is_empty()
        {
            save_task_plan(&base, &created.id, &source_plan).await?;
            copied_plan = true;
        }

        if let Ok(handoff_file) = task_handoff_path(&base, &created.id) {
            let _ = atomic_write_file(&handoff_file, &raw_brief, AtomicWriteOptions::default());
        }

        let handed_off_from = TaskHandoffOrigin {
            task_id: source_task.id.clone(),
            task_title: normalize_title(&source_task.title)?,
            branch: source_branch.clone(),
            handed_off_at,
            origin_mode: effective_origin_mode,
        };
        let brief_clone = raw_brief.clone();
        mutate_task(
            &base,
            &created.id,
            None,
            move |mut current, _now| async move {
                current.compacted_summary = Some(brief_clone);
                current.handed_off_from = Some(handed_off_from);
                current.provider_sessions = BTreeMap::new();
                Ok(TaskMutationOutput::state_only(current))
            },
        )
        .await?;

        let mode_label = format_origin_mode_label(effective_origin_mode, worktree_enabled);
        let mut extra_parts: Vec<&str> = vec![mode_label];
        if copied_plan {
            extra_parts.push("含 plan.md");
        }
        extra_parts.push("全新 0% 上下文");
        append_task_message(
            &base,
            &created.id,
            AppendTaskMessageInput::new(
                TaskMessageRole::System,
                format!(
                    "已从任务「{}」交接创建（{}）。",
                    source_task.title,
                    extra_parts.join(" · ")
                ),
            ),
            None,
        )
        .await?;

        Ok(())
    }
    .await;

    if let Err(err) = setup_result {
        let _ = cleanup_task_worktree(
            &base,
            &created.id,
            CleanupTaskWorktreeOptions {
                force: true,
                delete_branch: true,
                ..Default::default()
            },
        )
        .await;
        let _ = delete_task(&base, &created.id).await;
        return Err(err);
    }

    // Best-effort reverse link on source task; never fail the newly created task.
    let mut source_closed = false;
    let mut source_close_skipped_reason: Option<HandoffCloseSkippedReason> = None;
    let mut source_update_error: Option<String> = None;
    let want_close_source = input.close_source == Some(true);

    let reverse_res: MangosteenResult<()> = async {
        let source_has_unsaved_work = is_git_repo
            && source_insp
                .as_ref()
                .is_some_and(|i| i.dirty || i.has_unsaved_work);

        if want_close_source && source_has_unsaved_work {
            source_close_skipped_reason = Some(HandoffCloseSkippedReason::Dirty);
            record_task_handoff_link(
                &base,
                &source_task.id,
                RecordTaskHandoffLinkInput {
                    task_id: created.id.clone(),
                    task_title: resolved_title.clone(),
                    handed_off_at: Some(handed_off_at),
                    close_source: false,
                },
            )
            .await?;
        } else if want_close_source {
            let attempt: MangosteenResult<RecordTaskHandoffLinkResult> =
                if deps.executor.supports_exclusive_task_lock() {
                    let slot: Arc<Mutex<Option<RecordTaskHandoffLinkResult>>> =
                        Arc::new(Mutex::new(None));
                    let slot_inner = Arc::clone(&slot);
                    let base_clone = base.clone();
                    let src_id = source_task.id.clone();
                    let created_id = created.id.clone();
                    let title_clone = resolved_title.clone();
                    deps.executor
                        .with_exclusive_task_lock(
                            &base,
                            &source_task.id,
                            "源任务正在运行，交接后将保持打开",
                            Box::new(move || {
                                Box::pin(async move {
                                    let rec = record_task_handoff_link(
                                        &base_clone,
                                        &src_id,
                                        RecordTaskHandoffLinkInput {
                                            task_id: created_id,
                                            task_title: title_clone,
                                            handed_off_at: Some(handed_off_at),
                                            close_source: true,
                                        },
                                    )
                                    .await?;
                                    if let Ok(mut guard) = slot_inner.lock() {
                                        *guard = Some(rec);
                                    }
                                    Ok(())
                                })
                            }),
                        )
                        .await?;
                    slot.lock().ok().and_then(|mut g| g.take()).ok_or_else(|| {
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            "记录任务交接链接失败",
                        )
                    })
                } else if deps.executor.is_task_busy(&base, &source_task.id) {
                    Err(MangosteenError::new(
                        MangosteenErrorCode::AlreadyRunning,
                        "源任务正在运行，交接后将保持打开",
                    ))
                } else {
                    record_task_handoff_link(
                        &base,
                        &source_task.id,
                        RecordTaskHandoffLinkInput {
                            task_id: created.id.clone(),
                            task_title: resolved_title.clone(),
                            handed_off_at: Some(handed_off_at),
                            close_source: true,
                        },
                    )
                    .await
                };

            match attempt {
                Ok(recorded) => {
                    source_closed = recorded.state.status == TaskStatus::Closed;
                    source_close_skipped_reason = recorded.close_skipped_reason.map(Into::into);
                }
                Err(err) if err.code == MangosteenErrorCode::AlreadyRunning => {
                    source_close_skipped_reason = Some(HandoffCloseSkippedReason::Running);
                    record_task_handoff_link(
                        &base,
                        &source_task.id,
                        RecordTaskHandoffLinkInput {
                            task_id: created.id.clone(),
                            task_title: resolved_title.clone(),
                            handed_off_at: Some(handed_off_at),
                            close_source: false,
                        },
                    )
                    .await?;
                }
                Err(err) => return Err(err),
            }
        } else {
            record_task_handoff_link(
                &base,
                &source_task.id,
                RecordTaskHandoffLinkInput {
                    task_id: created.id.clone(),
                    task_title: resolved_title.clone(),
                    handed_off_at: Some(handed_off_at),
                    close_source: false,
                },
            )
            .await?;
        }

        if let Some(cb) = deps.on_source_updated {
            cb(&base, &source_task.id);
        }
        Ok(())
    }
    .await;

    if let Err(err) = reverse_res {
        source_update_error = Some(err.message);
    }

    if let Some(cb) = deps.on_target_created {
        cb(&base, &created.id);
    }

    let mut dispatch_result: Option<Value> = None;
    let mut dispatch_error: Option<String> = None;
    if let Some(trimmed_prompt) = input
        .initial_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match deps
            .executor
            .dispatch_task_turn(
                &base,
                &created.id,
                HandoffDispatchTurnInput {
                    text: trimmed_prompt.to_string(),
                    mode: TaskInteractionMode::Auto,
                    runner_override: input.runner_override,
                    dispatch: "send".to_string(),
                },
            )
            .await
        {
            Ok(val) => dispatch_result = Some(val),
            Err(err) => dispatch_error = Some(err.message),
        }
    }

    let new_insp = inspect_task_worktree(
        &base,
        &created.id,
        InspectTaskWorktreeOptions {
            sync_index: true,
            fresh: false,
        },
    )
    .await
    .ok();
    let runtime = deps
        .executor
        .get_runtime_signals_for_root(&base)
        .get(&created.id)
        .copied()
        .unwrap_or_default();
    let detail = get_task(
        &base,
        &created.id,
        &GetTaskOptions {
            diff_stats: new_insp.as_ref().map(|i| i.diff_stats),
            current_code_tree_hash: Some(
                new_insp.as_ref().and_then(|i| i.code_tree_hash.as_deref()),
            ),
            behind_commits: Some(new_insp.as_ref().map_or(0, |i| i.behind_commits)),
            current_base_branch_head: Some(
                new_insp
                    .as_ref()
                    .and_then(|i| i.current_base_branch_head.as_deref()),
            ),
            current_baseline_head: Some(new_insp.as_ref().and_then(|i| i.base_head.as_deref())),
            runtime,
        },
    )?;

    Ok(CreateHandedOffTaskResult {
        detail,
        copied_plan,
        origin_mode: effective_origin_mode,
        source_closed,
        source_close_skipped_reason,
        source_update_error,
        dispatch: dispatch_result,
        dispatch_error,
    })
}

/// Convenience alias for [`create_handed_off_task`].
pub async fn handoff_task(
    input: CreateHandedOffTaskInput,
    deps: CreateHandedOffTaskDeps<'_>,
) -> MangosteenResult<CreateHandedOffTaskResult> {
    create_handed_off_task(input, deps).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use mgs_core::engine::{
        AppendTaskMessageInput, CreateTaskInput, InitProjectInput, append_task_message,
        create_task, init_project, read_task_plan_markdown, read_task_state, save_task_plan,
    };
    use tempfile::TempDir;

    struct DummyHandoffExecutor;

    impl HandoffExecutorBridge for DummyHandoffExecutor {
        fn dispatch_task_turn<'a>(
            &'a self,
            _root: &'a Path,
            task_id: &'a str,
            input: HandoffDispatchTurnInput,
        ) -> BoxHandoffFuture<'a, MangosteenResult<Value>> {
            let tid = task_id.to_string();
            Box::pin(async move {
                Ok(serde_json::json!({
                    "kind": "started",
                    "taskId": tid,
                    "prompt": input.text
                }))
            })
        }

        fn get_runtime_signals_for_root(
            &self,
            _root: &Path,
        ) -> HashMap<String, RuntimeTaskSignals> {
            HashMap::new()
        }
    }

    #[tokio::test]
    async fn preview_and_create_handed_off_task_non_git_project() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        init_project(root, InitProjectInput::default())
            .await
            .unwrap();
        let source = create_task(
            root,
            CreateTaskInput {
                title: Some("API Source Task".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        save_task_plan(root, &source.id, "# Plan\n- Build API\n")
            .await
            .unwrap();
        append_task_message(
            root,
            &source.id,
            AppendTaskMessageInput::new(TaskMessageRole::User, "先实现后端 API"),
            None,
        )
        .await
        .unwrap();

        let preview = preview_task_handoff(root, &source.id, Some("继续做前端弹窗"))
            .await
            .unwrap();
        assert!(!preview.is_git_repo);
        assert!(preview.has_plan);
        assert!(preview.suggested_title.contains("继续做前端弹窗"));
        assert!(preview.brief_markdown.contains("继续做前端弹窗"));

        let exec = DummyHandoffExecutor;
        let result = create_handed_off_task(
            CreateHandedOffTaskInput {
                project_root: root.to_path_buf(),
                source_task_id: source.id.clone(),
                title: Some("Frontend Handoff Task".to_string()),
                goal: Some("继续做前端弹窗".to_string()),
                brief_markdown: Some("## 1. Goal & Next Step\nCustom edited brief\n".to_string()),
                origin_mode: Some(TaskHandoffOriginMode::CurrentBranch),
                copy_plan: Some(true),
                close_source: Some(false),
                initial_prompt: Some("开始前端弹窗".to_string()),
                runner_override: None,
            },
            CreateHandedOffTaskDeps {
                executor: &exec,
                on_source_updated: None,
                on_target_created: None,
            },
        )
        .await
        .unwrap();

        assert_eq!(result.origin_mode, TaskHandoffOriginMode::Base);
        assert!(result.copied_plan);
        assert_eq!(result.detail.state.title, "Frontend Handoff Task");
        assert_eq!(
            result.detail.state.compacted_summary.as_deref(),
            Some("## 1. Goal & Next Step\nCustom edited brief")
        );
        assert!(result.detail.state.provider_sessions.is_empty());
        assert_eq!(
            result
                .detail
                .state
                .handed_off_from
                .as_ref()
                .map(|o| o.task_id.as_str()),
            Some(source.id.as_str())
        );
        assert!(result.dispatch.is_some());
        assert!(
            read_task_plan_markdown(root, &result.detail.state.id)
                .unwrap()
                .is_some_and(|p| p.contains("Build API"))
        );
        let updated_source = read_task_state(root, &source.id).unwrap();
        assert_eq!(
            updated_source
                .handed_off_to
                .as_ref()
                .and_then(|v| v.first())
                .map(|t| t.task_id.as_str()),
            Some(result.detail.state.id.as_str())
        );
    }
}
