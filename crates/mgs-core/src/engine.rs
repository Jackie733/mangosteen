//! Unified Mangosteen domain engine facade shared across CLI, server, Hub, and desktop transports.
//!
//! Mirrors `src/core/engine.ts` by re-exporting all core store, task engine, worktree lifecycle,
//! checks, diff/preview, delivery, general workspace, prompts, skills, and rewind APIs.

pub use crate::task_store::{
    EffectiveTaskSignals, ObservedTaskContext, PlanMarkdownPatch, TaskMutationOutput,
    UpdateIndexDiffStatsOptions, compute_effective_task_signals, compute_task_plan_sha256,
    create_task_record, delete_task_plan_markdown, delete_task_record, ensure_git_local_exclude,
    generate_task_id, is_project_initialized, mangosteen_dir, mutate_task, project_meta_path,
    read_project_meta, read_project_meta_or_null, read_task_index, read_task_plan_markdown,
    read_task_plan_snapshot, read_task_state, read_task_state_or_null, rebuild_task_index,
    resolve_effective_review_verdict, save_task_plan_snapshot, task_attachments_dir_path,
    task_checks_dir, task_dir, task_handoff_path, task_json_path, task_plan_path,
    task_rewind_backups_dir, task_runs_dir, tasks_index_path, tasks_root_dir, to_task_pr_summary,
    update_task_index_diff_stats, write_project_meta, write_task_plan_markdown,
};

pub use crate::task_engine::{
    AppendTaskMessageInput, AppendTaskMessagePrecondition, AppendTaskMessageResult,
    ApplyHarnessTitleResult, ClearAttentionRule, ComputeTaskDetailOptions, CreateTaskInput,
    CreateTaskWorktreeInput, DeriveTaskStatusInput, EnqueueTurnInput, EnvSanitizePurpose,
    FinalizeRunStartCommitOptions, GeneratedAttachmentInput, GetTaskOptions,
    HUB_INTERRUPTED_ATTENTION_REASON, InitProjectInput, ListTasksOptions, ListTasksScope,
    ProjectStatus, ProjectWorktreePatch, RecordTaskDeliveryOptions, ReviewObservation,
    RuntimeTaskSignals, SanitizeEnvOptions, TaskPromotionCloseSkippedReason, TaskWorktreePatch,
    UpdateProjectConfigPatch, UpdateTaskMetaOptions, UpdateTaskMetaPatch,
    allocate_task_dispatch_seq, append_task_message, apply_harness_task_title,
    auto_detect_project_checks, build_sanitized_child_env, claim_task_attachments,
    clear_queued_turns, clear_task_provider_sessions, close_task, compare_task_summaries,
    compute_task_detail, compute_task_summary, create_task, delete_task, delete_task_attachment,
    delete_task_plan, derive_task_status, enqueue_turn, ensure_project_initialized,
    finalize_run_start_commit, get_project_meta, get_project_status, get_task, get_task_detail,
    ingest_task_generated_attachments, init_project, is_task_auto_title_eligible,
    list_code_root_files, list_tasks, make_run_id, mark_task_provider_session_unhealthy,
    peek_queued_turn, record_native_compaction_cursor, record_task_checks, record_task_delivery,
    record_task_handoff_link, record_task_promotion, record_task_review, remove_queued_turn,
    remove_task_message, reopen_task, resolve_paste_blocks_from_hints, save_task_plan,
    serve_task_attachment, trim_task_messages, update_project_config, update_queued_turn,
    update_review_finding_disposition, update_task_meta, update_task_provider_session,
    upsert_task_run,
};

pub use crate::attachments::{
    ServedAttachment, build_served_image_response, serve_worktree_image,
    validate_exact_relative_image_path,
};

pub use crate::task_worktree::{
    CaptureTaskReviewSnapshotOptions, CaptureTaskRunCheckpointOptions,
    CaptureTaskWorktreeCheckpointOptions, CaptureWorktreeDurableBackupOptions,
    CapturedReviewSnapshot, CapturedRunCheckpoint, CapturedWorktreeCheckpoint,
    CascadeFastForwardOptions, CleanupTaskWorktreeOptions, CleanupTaskWorktreeResult,
    CommitTaskWipCheckpointOptions, CommitTaskWipCheckpointResult, CreateTaskWorktreeOptions,
    DetectWorktreeFileOverlapsOptions, EnsureTaskWorktreeMountedOptions,
    EnsureTaskWorktreeMountedResult, InspectTaskWorktreeOptions,
    InspectWorktreeStateFingerprintOptions, ParsedGitNumstat, RecycleIdleCleanWorktreesOptions,
    ResolveTaskCodeRootOptions, RestoreTaskWorktreeToCheckpointOptions, RestoredWorktreeCheckpoint,
    RollbackTaskWipResult, SetupTaskWorktreeOptions, SyncTaskWorktreeResult,
    TaskWorktreeInspection, WORKTREE_SETUP_TIMEOUT_MS, WorktreeCommitDiffPreview,
    WorktreeDurableBackup, WorktreeFileOverlap, WorktreeStateFingerprint,
    apply_snapshot_tree_to_worktree, capture_task_review_snapshot, capture_task_run_checkpoint,
    capture_task_worktree_checkpoint, capture_worktree_durable_backup,
    cascade_fast_forward_clean_worktrees, cleanup_task_worktree, commit_task_wip_checkpoint,
    create_task_worktree, delete_ephemeral_task_snapshot_refs, delete_worktree_snapshot_ref,
    detect_worktree_file_overlaps, ensure_task_worktree, ensure_task_worktree_mounted,
    inspect_task_worktree, inspect_worktree_state_fingerprint, is_task_owned_ephemeral_branch,
    list_task_wip_checkpoints, list_upstream_changed_files, parse_git_numstat_async,
    preview_task_worktree_diff_against_commit, prune_task_checkpoint_refs, prune_task_review_refs,
    recycle_idle_clean_worktrees, resolve_base_branch_tip_async, resolve_task_branch_mode,
    resolve_task_code_root, restore_task_worktree_to_checkpoint, review_ref_name,
    rollback_task_to_wip_checkpoint, setup_task_worktree, sync_task_worktree_with_main,
    task_worktrees_root_dir,
};

pub use mgs_git::list_recent_commit_subjects;

pub use crate::task_delivery::{
    BoxCleanupFuture, CheckTaskBusyFn, ClaimVerifiedTaskChecksOptions,
    CommitTaskAttachedBranchOptions, CommitTaskAttachedBranchResult, CreateTaskPrOptions,
    CreateTaskPrResult, DEFAULT_CHECK_TIMEOUT_MS, DeliveryVerificationCheckSignal,
    DeliveryVerificationReviewSignal, DeliveryVerificationSignal, DetectedRemoteProvider,
    FallbackDeliveryText, GetTaskDiffOptions, LiveRevisionOrigin, MergeTaskToMainOptions,
    MergeTaskToMainResult, OnCheckStartFn, PrWorktreeRetainReason, PushTaskDeliveryOptions,
    PushTaskDeliveryResult, RepoFilePreviewSource, ResolveTaskRevisionSourceOptions,
    ReusableCheckResult, RunTaskChecksOptions, ServeTaskDiffImageOptions, SyncTaskPrStatusOptions,
    SyncTaskPrStatusResult, TargetBranchCheckedOutIn, TaskCheckStartInfo, TaskDiffResponse,
    TaskRepoFilePreview, TaskRevisionSource, WithCleanupLockFn, build_fallback_delivery_text,
    claim_verified_task_checks, commit_task_attached_branch, compose_pr_body, create_task_pr,
    detect_remote_provider, get_task_diff, matches_check_path_patterns, merge_task_to_main,
    push_task_delivery_to_remote, read_task_repo_file_preview, resolve_delivered_commit_candidates,
    resolve_max_concurrent_checks, resolve_task_revision_source, run_task_checks,
    serve_task_diff_image, sync_task_pr_status,
};

pub use crate::general_workspace::{
    GENERAL_PROJECT_META_ID, InitializedGeneralWorkspace, ReadScratchFileOptions,
    ReadScratchFileResult, ScratchFileEntry, ensure_general_task_scratch_dir,
    ensure_general_workspace_initialized_sync, general_scratch_root, general_task_scratch_dir_path,
    general_workspace_root, is_general_workspace, is_general_workspace_meta,
    is_general_workspace_path, list_general_task_scratch_files, read_general_task_scratch_file,
    remove_general_task_scratch_dir, resolve_hub_base_dir, resolve_workspace_kind,
};

pub use crate::prompts::{
    CHECK_FIX_GUIDANCE, REVIEW_FIX_GUIDANCE, format_check_fix_prompt,
    format_consultation_adopt_prompt, format_review_fix_prompt, is_failed_check_result,
    is_generated_check_fix_prompt, is_generated_review_fix_prompt,
};

pub use crate::skills::{
    LoadedSkillContent, ParsedSkillFrontmatter, discover_project_skills, discover_user_skills,
    load_skill_prompt_content,
};

pub use crate::task_rewind::{
    RewindTaskToMessageInput, UndoTaskRewindResult, capture_task_message_checkpoint,
    execute_task_rewind, preview_task_rewind, rewind_task_to_message, undo_task_rewind,
};
