//! Transparent delivery safety checks, 3-state topology-aware local merge, attached-branch
//! milestone commits, non-force remote push, GitHub PR creation/update, and fail-closed PR sync.
//!
//! Mirrors `src/core/task_delivery.ts`.

use std::collections::HashSet;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_git::{
    CaptureWorkingTreeOptions, MergeIntoUncheckedOutBranchOptions, MergeTreeConflictOptions,
    ObserveGitChangesOptions, PushBranchOptions, SnapshotOptions, capture_working_tree_tree_oid,
    compute_commit_content_tree_fingerprint, exec_git, exec_git_default, get_git_remote_url,
    has_merge_commits_between, inspect_merge_tree_conflict, is_ancestor_commit,
    is_branch_content_landed, list_git_worktrees, merge_into_unchecked_out_branch,
    observe_git_changes, observe_git_dirty_status, observe_git_snapshot, push_branch_to_remote,
    resolve_default_base_branch, resolve_git_commit_env_async, rev_parse_commit,
    squash_branch_commits_to_single_commit,
};
use mgs_protocol::{
    CascadeSyncItemResult, ChangedFile, GitRemoteProvider, MangosteenError, MangosteenErrorCode,
    MangosteenResult, PrState, RunStatus, TaskDeliveryMode, TaskDeliveryState, TaskDiffStats,
    TaskMessageRole, TaskPrLink, TaskState, TaskStatus,
};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::code_lock::{CodeRootLockMode, CodeRootLockOwner, with_code_root_lock};
use crate::fs::canonical_root;
use crate::general_workspace::{is_general_workspace, is_general_workspace_meta};
use crate::github::{
    CreateOrUpdateGitHubPrInput, GitHubCommandDeps, create_or_update_github_pr, view_github_pr,
};
use crate::task_engine::{
    AppendTaskMessageInput, ClearAttentionRule, RecordTaskDeliveryOptions, append_task_message,
    record_task_delivery,
};
use crate::task_store::{
    UpdateIndexDiffStatsOptions, read_project_meta, read_task_index, read_task_state,
    update_task_index_diff_stats,
};
use crate::task_worktree::{
    CascadeFastForwardOptions, CleanupTaskWorktreeOptions, CommitTaskWipCheckpointOptions,
    InspectTaskWorktreeOptions, cascade_fast_forward_clean_worktrees, cleanup_task_worktree,
    commit_task_wip_checkpoint, inspect_task_worktree, is_task_owned_ephemeral_branch,
};
use crate::validate::{sanitize_output, validate_git_branch_name, validate_git_remote_name};

// Re-export split diff/preview and checks modules so existing imports remain 100% compatible.
pub use crate::task_checks::{
    ClaimVerifiedTaskChecksOptions, DEFAULT_CHECK_TIMEOUT_MS, OnCheckStartFn, ReusableCheckResult,
    RunTaskChecksOptions, TaskCheckStartInfo, claim_verified_task_checks,
    matches_check_path_patterns, resolve_max_concurrent_checks, run_task_checks,
};
pub use crate::task_diff_preview::{
    DetectedRemoteProvider, GetTaskDiffOptions, LiveRevisionOrigin, RepoFilePreviewSource,
    ResolveTaskRevisionSourceOptions, ServeTaskDiffImageOptions, TargetBranchCheckedOutIn,
    TaskDiffResponse, TaskRepoFilePreview, TaskRevisionSource, detect_remote_provider,
    get_task_diff, read_task_repo_file_preview, resolve_delivered_commit_candidates,
    resolve_task_revision_source, serve_task_diff_image,
};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryVerificationCheckSignal {
    pub name: String,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryVerificationReviewSignal {
    pub verdict: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryVerificationSignal {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<Vec<DeliveryVerificationCheckSignal>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<DeliveryVerificationReviewSignal>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackDeliveryText {
    pub subject: String,
    pub body: String,
    pub pr_body: String,
}

#[derive(Debug, Clone, Default)]
pub struct MergeTaskToMainOptions {
    pub commit_message: Option<String>,
    pub target_branch: Option<String>,
    pub delete_source_branch: bool,
    pub push: bool,
    pub remote: Option<String>,
    pub active_task_ids: Option<HashSet<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeTaskToMainResult {
    pub delivery: TaskDeliveryState,
    pub cascade_results: Vec<CascadeSyncItemResult>,
}

#[derive(Debug, Clone, Default)]
pub struct CommitTaskAttachedBranchOptions {
    pub commit_message: Option<String>,
    pub push: bool,
    pub remote: Option<String>,
    /// Defaults to `true` (`None` releases local worktree, matching TS `opts.releaseLocalWorktree !== false`).
    pub release_local_worktree: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitTaskAttachedBranchResult {
    pub delivery: TaskDeliveryState,
}

#[derive(Debug, Clone, Default)]
pub struct PushTaskDeliveryOptions {
    pub remote: Option<String>,
    pub expected_commit_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushTaskDeliveryResult {
    pub delivery: TaskDeliveryState,
}

#[derive(Default)]
pub struct CreateTaskPrOptions<'a> {
    pub commit_message: Option<String>,
    pub pr_title: Option<String>,
    pub pr_body: Option<String>,
    pub base_branch: Option<String>,
    pub release_local_worktree: bool,
    pub github_deps: Option<&'a GitHubCommandDeps<'a>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateTaskPrResult {
    pub delivery: TaskDeliveryState,
    pub pr: TaskPrLink,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrWorktreeRetainReason {
    TaskBusy,
    WorktreeLocked,
    GitUnreadable,
    DirtyOrDiverged,
}

pub type CheckTaskBusyFn = Arc<dyn Fn() -> bool + Send + Sync>;
pub type BoxCleanupFuture = Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send>>;
pub type WithCleanupLockFn = Arc<dyn Fn(BoxCleanupFuture) -> BoxCleanupFuture + Send + Sync>;

#[derive(Default)]
pub struct SyncTaskPrStatusOptions<'a> {
    pub github_deps: Option<&'a GitHubCommandDeps<'a>>,
    /// Kept for backward compatibility; fail-closed safe cleanup is always the default
    /// unless `force_discard_worktree: true` is explicitly passed.
    pub safe_auto_cleanup: Option<bool>,
    /// Explicitly discard dirty or diverged local worktree edits on merged PR sync. Defaults to false.
    pub force_discard_worktree: bool,
    /// True when the task currently has an active run/pipeline; blocks destructive cleanup.
    pub is_task_busy: bool,
    /// Live re-check invoked inside cleanup lock (ignoring the cleanup lock itself).
    pub check_task_busy: Option<CheckTaskBusyFn>,
    /// Optional per-task exclusive lock held across merged-PR worktree inspection and cleanup.
    pub with_cleanup_lock: Option<WithCleanupLockFn>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTaskPrStatusResult {
    pub pr: TaskPrLink,
    pub merged: bool,
    pub cleaned_worktree: bool,
    pub pr_changed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_cleared: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retained_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retain_reason: Option<PrWorktreeRetainReason>,
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

fn now_millis_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn lock_owner(kind: &str, task_id: &str) -> CodeRootLockOwner {
    CodeRootLockOwner {
        kind: kind.to_string(),
        task_id: Some(task_id.to_string()),
        run_id: None,
    }
}

fn is_full_oid(value: &str) -> bool {
    let len = value.len();
    (40..=64).contains(&len) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn short_hash(oid: &str) -> String {
    oid.chars().take(8).collect()
}

// ---------------------------------------------------------------------------
// Deterministic PR / delivery text composers
// ---------------------------------------------------------------------------

/// Deterministic PR body: model output only feeds `## 变更`; verification is composed in code.
pub fn compose_pr_body(body: &str, verification: Option<&DeliveryVerificationSignal>) -> String {
    let body_trimmed = body.trim();
    let mut sections = vec![format!(
        "## 变更\n{}",
        if body_trimmed.is_empty() {
            "- 见 Diff"
        } else {
            body_trimmed
        }
    )];
    let mut lines = Vec::new();
    if let Some(v) = verification {
        for check in v.checks.as_deref().unwrap_or(&[]) {
            let label = if check.skipped == Some(true) {
                match check.skip_reason.as_deref().filter(|s| !s.is_empty()) {
                    Some(reason) => format!("已跳过（{reason}）"),
                    None => "已跳过".to_string(),
                }
            } else if check.cancelled == Some(true) {
                "已取消".to_string()
            } else if check.timed_out == Some(true) {
                "超时".to_string()
            } else if check.passed {
                "通过".to_string()
            } else {
                "失败".to_string()
            };
            lines.push(format!("- {}：{}", check.name, label));
        }
        if let Some(ref review) = v.review {
            match review.summary.as_deref().filter(|s| !s.is_empty()) {
                Some(summary) => lines.push(format!("- 代码审查：{}（{summary}）", review.verdict)),
                None => lines.push(format!("- 代码审查：{}", review.verdict)),
            }
        }
    }
    if !lines.is_empty() {
        sections.push(format!("## 验证\n{}", lines.join("\n")));
    }
    sections.join("\n\n")
}

/// Deterministic delivery text used before any model call and whenever the model path fails.
pub fn build_fallback_delivery_text(
    subject: &str,
    files: &[ChangedFile],
    _diff_stats: TaskDiffStats,
    verification: Option<&DeliveryVerificationSignal>,
) -> FallbackDeliveryText {
    let subject = subject.trim().to_string();
    let body = files
        .iter()
        .take(8)
        .map(|file| {
            let stats = if file.additions.is_some() || file.deletions.is_some() {
                format!(
                    "（+{}/-{}）",
                    file.additions.unwrap_or(0),
                    file.deletions.unwrap_or(0)
                )
            } else {
                String::new()
            };
            format!("- `{}`{}", file.path, stats)
        })
        .collect::<Vec<_>>()
        .join("\n");
    let pr_body = compose_pr_body(&body, verification);
    FallbackDeliveryText {
        subject,
        body,
        pr_body,
    }
}

// ---------------------------------------------------------------------------
// History-safe worktree squash before delivery
// ---------------------------------------------------------------------------

/// History-safe commit preparation before delivery:
/// - Ephemeral `spawn` branches: squashes all task commits since `squash_base` into 1 clean commit.
/// - User-owned `attach` branches: never rewrites commits predating `state.worktree.base_head` or
///   already pushed to `origin/<branch>`, and never collapses across manual merge commits.
async fn squash_worktree_for_delivery(
    wt: &Path,
    task_id: &str,
    state: &TaskState,
    squash_base: Option<&str>,
    commit_message: &str,
    remote_name: &str,
) -> MangosteenResult<String> {
    let is_owned = is_task_owned_ephemeral_branch(&state.worktree);
    let wt_buf = wt.to_path_buf();
    let task_id_owned = task_id.to_string();
    let state_wt = state.worktree.clone();
    let squash_base_owned = squash_base.map(ToString::to_string);
    let commit_message_owned = commit_message.to_string();
    let remote_owned = remote_name.to_string();

    let lock_wt = wt_buf.clone();
    with_code_root_lock(
        &lock_wt,
        CodeRootLockMode::Write,
        lock_owner("delivery:squash", task_id),
        None,
        move |_lease| async move {
            let wt = wt_buf.as_path();
            let Some(cur_head) = rev_parse_commit(wt, "HEAD").await else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "无法读取当前 Worktree HEAD",
                ));
            };

            // Pin and verify the expected task branch at the start of squash so a concurrent checkout to
            // another branch pointing at the same commit can never have that unrelated branch rewritten.
            let expected_branch = state_wt
                .branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let expected_head_ref = expected_branch.map(|b| format!("refs/heads/{b}"));
            let initial_head_ref = match exec_git_default(wt, &["symbolic-ref", "-q", "HEAD"]).await
            {
                Ok(r) if r.code == 0 => r.stdout_lossy().trim().to_string(),
                _ => String::new(),
            };
            if let Some(ref exp_ref) = expected_head_ref
                && initial_head_ref != *exp_ref
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    format!(
                        "Worktree 当前检出分支与任务分支 {} 不一致，已中止压缩提交以防改写无关分支",
                        expected_branch.unwrap_or("")
                    ),
                ));
            }
            let pinned_target_ref: Option<String> = expected_head_ref.or_else(|| {
                (!initial_head_ref.is_empty()).then_some(initial_head_ref)
            });
            if let Some(ref pinned) = pinned_target_ref {
                let ref_tip = rev_parse_commit(wt, pinned).await;
                if ref_tip.as_deref() != Some(cur_head.as_str()) {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::RevisionConflict,
                        format!(
                            "目标分支 {} 引用与当前 HEAD 不一致，请重试",
                            expected_branch.unwrap_or(pinned.as_str())
                        ),
                    ));
                }
            }

            if is_owned {
                if let Some(ref sb) = squash_base_owned
                    && sb != &cur_head
                {
                    squash_branch_commits_to_single_commit(wt, sb, &commit_message_owned).await?;
                }
                return Ok(rev_parse_commit(wt, "HEAD").await.unwrap_or(cur_head));
            }

            // Attach mode: protect pre-task history & commits already published on remote.
            let mut floor = state_wt
                .base_head
                .clone()
                .or_else(|| squash_base_owned.clone());
            if let Some(branch) = expected_branch {
                let remote_ref = format!("refs/remotes/{remote_owned}/{branch}");
                if let Some(remote_tip) = rev_parse_commit(wt, &remote_ref).await
                    && is_ancestor_commit(wt, &remote_tip, &cur_head).await
                {
                    let should_advance_floor = match floor.as_deref() {
                        None => true,
                        Some(f) => is_ancestor_commit(wt, f, &remote_tip).await,
                    };
                    if should_advance_floor {
                        floor = Some(remote_tip);
                    }
                }
            }

            let Some(floor) = floor else {
                return Ok(cur_head);
            };
            if floor == cur_head || !is_ancestor_commit(wt, &floor, &cur_head).await {
                return Ok(cur_head);
            }

            let has_merges = has_merge_commits_between(wt, &floor, &cur_head).await;
            if !has_merges {
                squash_branch_commits_to_single_commit(wt, &floor, &commit_message_owned).await?;
                return Ok(rev_parse_commit(wt, "HEAD").await.unwrap_or(cur_head));
            }

            // When merges exist inside `floor..HEAD`:
            // 1) If the entire first-parent lineage since `floor` consists ONLY of platform-created sync merges
            //    (`sync(taskId):`) and `wip(taskId):` checkpoints (zero manual user commits or manual merges),
            //    synthesize a single clean commit with `commit_message` that preserves ALL external merged upstream
            //    parents (`-p floor -p ext1 ...`) so Git merge ancestry remains intact while eliminating raw `wip(...)` noise.
            let wip_prefix = format!("wip({task_id_owned}):");
            let sync_merge_prefix = format!("sync({task_id_owned}):");
            let range = format!("{floor}..{cur_head}");
            if let Ok(fp_res) = exec_git_default(
                wt,
                &[
                    "log",
                    "--first-parent",
                    "--reverse",
                    "--format=%H%x1f%P%x1f%s",
                    &range,
                ],
            )
            .await
                && fp_res.code == 0
            {
                struct ChainCommit {
                    parents: Vec<String>,
                    subject: String,
                }
                let chain: Vec<ChainCommit> = fp_res
                    .stdout_lossy()
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty())
                    .map(|line| {
                        let mut parts = line.split('\x1f');
                        let _hash = parts.next().unwrap_or("");
                        let parents_raw = parts.next().unwrap_or("");
                        let subject = parts.collect::<Vec<_>>().join("\x1f").trim().to_string();
                        let parents = parents_raw
                            .split_whitespace()
                            .filter(|p| !p.is_empty())
                            .map(ToString::to_string)
                            .collect();
                        ChainCommit { parents, subject }
                    })
                    .collect();

                let chain_starts_at_floor = chain
                    .first()
                    .and_then(|c| c.parents.first())
                    .map(String::as_str)
                    == Some(floor.as_str());
                let merge_commits: Vec<&ChainCommit> =
                    chain.iter().filter(|c| c.parents.len() >= 2).collect();
                let non_merge_commits: Vec<&ChainCommit> =
                    chain.iter().filter(|c| c.parents.len() <= 1).collect();
                let can_synthesize_sync_history = chain_starts_at_floor
                    && !merge_commits.is_empty()
                    && !non_merge_commits.is_empty()
                    && merge_commits
                        .iter()
                        .all(|c| c.subject.starts_with(&sync_merge_prefix))
                    && non_merge_commits
                        .iter()
                        .all(|c| c.subject.starts_with(&wip_prefix));

                if can_synthesize_sync_history {
                    let mut raw_ext_parents: Vec<String> = Vec::new();
                    for c in &chain {
                        if c.parents.len() >= 2 {
                            for p in &c.parents[1..] {
                                if !p.is_empty()
                                    && p != &floor
                                    && !raw_ext_parents.iter().any(|x| x == p)
                                {
                                    raw_ext_parents.push(p.clone());
                                }
                            }
                        }
                    }
                    // Keep only non-redundant external parents (not already an ancestor of floor or a newer external parent).
                    let mut kept_ext_parents: Vec<String> = Vec::new();
                    for i in 0..raw_ext_parents.len() {
                        let candidate = &raw_ext_parents[i];
                        if is_ancestor_commit(wt, candidate, &floor).await {
                            continue;
                        }
                        let mut subsumed = false;
                        for later in &raw_ext_parents[(i + 1)..] {
                            if is_ancestor_commit(wt, candidate, later).await {
                                subsumed = true;
                                break;
                            }
                        }
                        if !subsumed {
                            kept_ext_parents.push(candidate.clone());
                        }
                    }

                    let tree_spec = format!("{cur_head}^{{tree}}");
                    let tree_oid = match exec_git_default(wt, &["rev-parse", &tree_spec]).await {
                        Ok(r) if r.code == 0 => r.stdout_lossy().trim().to_string(),
                        _ => String::new(),
                    };
                    if !is_full_oid(&tree_oid) {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            "创建压缩交付提交失败：无法解析当前提交树",
                        ));
                    }

                    let commit_env = resolve_git_commit_env_async(wt).await;
                    let should_sign = match exec_git_default(
                        wt,
                        &["config", "--bool", "--get", "commit.gpgSign"],
                    )
                    .await
                    {
                        Ok(r) if r.code == 0 => r.stdout_lossy().trim().eq_ignore_ascii_case("true"),
                        _ => false,
                    };

                    let mut commit_args: Vec<&str> = vec!["commit-tree", &tree_oid, "-p", &floor];
                    for ext in &kept_ext_parents {
                        commit_args.push("-p");
                        commit_args.push(ext.as_str());
                    }
                    if should_sign {
                        commit_args.push("--gpg-sign");
                    }
                    commit_args.push("-F");
                    commit_args.push("-");

                    let msg_stdin = format!("{}\n", commit_message_owned.trim());
                    let synth_res = exec_git(
                        wt,
                        &commit_args,
                        30_000,
                        Some(&msg_stdin),
                        Some(&commit_env),
                    )
                    .await
                    .map_err(|e| {
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("创建压缩交付提交失败：{e}"),
                        )
                    })?;
                    if synth_res.code != 0 {
                        let raw_err = {
                            let s = synth_res.stderr_lossy();
                            if !s.trim().is_empty() {
                                s.trim().to_string()
                            } else {
                                synth_res.stdout_lossy().trim().to_string()
                            }
                        };
                        let detail = sanitize_output(&raw_err, 400).text;
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            if detail.is_empty() {
                                "创建压缩交付提交失败".to_string()
                            } else {
                                format!("创建压缩交付提交失败：{detail}")
                            },
                        ));
                    }
                    let synth_oid = synth_res.stdout_lossy().trim().to_string();
                    if !is_full_oid(&synth_oid) {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            "创建压缩交付提交失败：返回了无效的提交哈希",
                        ));
                    }

                    // Advance ONLY the pinned task branch ref atomically with expected old HEAD instead
                    // of `git reset --hard` — never clobbering concurrent editor saves or rewriting an unrelated branch.
                    if let Some(ref pinned) = pinned_target_ref {
                        let cur_head_ref =
                            match exec_git_default(wt, &["symbolic-ref", "-q", "HEAD"]).await {
                                Ok(r) if r.code == 0 => r.stdout_lossy().trim().to_string(),
                                _ => String::new(),
                            };
                        if cur_head_ref != *pinned {
                            return Err(MangosteenError::new(
                                MangosteenErrorCode::RevisionConflict,
                                format!(
                                    "Worktree 分支在提交期间已切换（预期 {}），已中止以防改写无关分支",
                                    expected_branch.unwrap_or(pinned.as_str())
                                ),
                            ));
                        }
                    }

                    let reflog_msg = format!("mangosteen: deliver squash ({task_id_owned})");
                    let update_res = if let Some(ref pinned) = pinned_target_ref {
                        exec_git(
                            wt,
                            &["update-ref", "-m", &reflog_msg, pinned, &synth_oid, &cur_head],
                            15_000,
                            None,
                            Some(&commit_env),
                        )
                        .await
                    } else {
                        exec_git(
                            wt,
                            &[
                                "update-ref",
                                "--no-deref",
                                "-m",
                                &reflog_msg,
                                "HEAD",
                                &synth_oid,
                                &cur_head,
                            ],
                            15_000,
                            None,
                            Some(&commit_env),
                        )
                        .await
                    };
                    let update_res = update_res.map_err(|e| {
                        MangosteenError::new(
                            MangosteenErrorCode::RevisionConflict,
                            format!("分支 HEAD 在提交期间发生变化，已中止以防覆盖并发改动：{e}"),
                        )
                    })?;
                    if update_res.code != 0 {
                        let raw_err = {
                            let s = update_res.stderr_lossy();
                            if !s.trim().is_empty() {
                                s.trim().to_string()
                            } else {
                                update_res.stdout_lossy().trim().to_string()
                            }
                        };
                        let detail = sanitize_output(&raw_err, 400).text;
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::RevisionConflict,
                            if detail.is_empty() {
                                "分支 HEAD 在提交期间发生变化，已中止以防覆盖并发改动".to_string()
                            } else {
                                format!(
                                    "分支 HEAD 在提交期间发生变化，已中止以防覆盖并发改动：{detail}"
                                )
                            },
                        ));
                    }
                    return Ok(synth_oid);
                }
            }

            // 2) Otherwise (manual non-WIP commits exist before the latest merge), only squash trailing
            //    contiguous `wip(taskId):` checkpoints after the latest merge commit, preserving manual history.
            let latest_merge = match exec_git_default(
                wt,
                &["rev-list", "--merges", "-n", "1", &range],
            )
            .await
            {
                Ok(r) if r.code == 0 => r.stdout_lossy().trim().to_string(),
                _ => String::new(),
            };
            if latest_merge.is_empty() || latest_merge == cur_head {
                return Ok(cur_head);
            }
            let after_range = format!("{latest_merge}..{cur_head}");
            if let Ok(after_res) =
                exec_git_default(wt, &["log", "--format=%s", &after_range]).await
                && after_res.code == 0
            {
                let subjects: Vec<String> = after_res
                    .stdout_lossy()
                    .lines()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if !subjects.is_empty() && subjects.iter().all(|s| s.starts_with(&wip_prefix)) {
                    squash_branch_commits_to_single_commit(
                        wt,
                        &latest_merge,
                        &commit_message_owned,
                    )
                    .await?;
                }
            }
            Ok(rev_parse_commit(wt, "HEAD").await.unwrap_or(cur_head))
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// merge_task_to_main (3-state topology-aware local merge)
// ---------------------------------------------------------------------------

async fn merge_into_checked_out_dir(
    dir: &Path,
    branch: &str,
    target_branch: &str,
    commit_message: &str,
    task_head_oid: &str,
    is_main_target: bool,
) -> MangosteenResult<String> {
    let env = resolve_git_commit_env_async(dir).await;
    let ff_attempt = exec_git(
        dir,
        &["merge", "--ff-only", branch],
        60_000,
        None,
        Some(&env),
    )
    .await;
    let res = match ff_attempt {
        Ok(r) if r.code == 0 => r,
        Ok(_) => match exec_git(
            dir,
            &["merge", "--no-ff", "-m", commit_message, branch],
            60_000,
            None,
            Some(&env),
        )
        .await
        {
            Ok(r) => r,
            Err(err) => {
                let _ = exec_git_default(dir, &["merge", "--abort"]).await;
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "合入 {target_branch} 执行异常或超时，已尝试中止合并：{}",
                        sanitize_output(&err.to_string(), 500).text
                    ),
                ));
            }
        },
        Err(err) => {
            let _ = exec_git_default(dir, &["merge", "--abort"]).await;
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!(
                    "合入 {target_branch} 执行异常或超时，已尝试中止合并：{}",
                    sanitize_output(&err.to_string(), 500).text
                ),
            ));
        }
    };

    if res.code != 0 {
        let _ = exec_git_default(dir, &["merge", "--abort"]).await;
        let detail = {
            let stderr = res.stderr_lossy();
            let stdout = res.stdout_lossy();
            if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else if !stdout.trim().is_empty() {
                stdout.trim().to_string()
            } else {
                format!("git merge exited {}", res.code)
            }
        };
        let hint = if is_main_target {
            format!("建议先同步 {target_branch} 并在对话中让 Agent 解决冲突")
        } else {
            format!("建议先同步 {target_branch} 后重试")
        };
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            format!(
                "合入 {target_branch} 遇到冲突，已自动中止合并。{hint}：{}",
                sanitize_output(&detail, 500).text
            ),
        ));
    }

    let landed_commit = rev_parse_commit(dir, "HEAD").await;
    match landed_commit {
        Some(ref landed) if is_ancestor_commit(dir, task_head_oid, landed).await => {
            Ok(landed.clone())
        }
        other => {
            let head_short = other
                .as_deref()
                .map(short_hash)
                .unwrap_or_else(|| "unknown".to_string());
            Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!(
                    "合入 {target_branch} 后未能验证提交 {} 已落地（HEAD={head_short}），已中止清理以防改动丢失",
                    short_hash(task_head_oid)
                ),
            ))
        }
    }
}

/// Transparent local merge delivery (zero hard verification/acceptance gates) with 3-state
/// topology-aware merge:
/// - State A (targetBranch unchecked out): atomic object-layer merge (`update-ref` / `merge-tree`
///   + `commit-tree`), never switches or blocks on an unrelated dirty main checkout.
/// - State B (targetBranch checked out in main): merges cleanly in main after dirty check.
/// - State C (targetBranch checked out in another worktree): merges in that worktree if idle & clean.
pub async fn merge_task_to_main(
    project_root: &Path,
    task_id: &str,
    opts: MergeTaskToMainOptions,
) -> MangosteenResult<MergeTaskToMainResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持合入分支操作",
        ));
    }
    let remote_name = if opts.push || opts.remote.is_some() {
        let raw = opts
            .remote
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("origin");
        validate_git_remote_name(raw)?
    } else {
        "origin".to_string()
    };

    let state = read_task_state(&base, task_id)?;
    let (Some(wt_path_str), Some(branch)) = (
        state.worktree.path.as_deref(),
        state.worktree.branch.clone(),
    ) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前任务没有可合入的独立 Worktree 沙箱",
        ));
    };
    if !state.worktree.enabled || !Path::new(wt_path_str).exists() || branch.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前任务没有可合入的独立 Worktree 沙箱",
        ));
    }
    let wt = canonical_root(Path::new(wt_path_str))?;
    let is_owned = is_task_owned_ephemeral_branch(&state.worktree);
    let commit_message = {
        let preferred = opts
            .commit_message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let fallback_title = (!state.title.trim().is_empty()).then_some(state.title.trim());
        preferred
            .or(fallback_title)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("Task {task_id}"))
    };

    let main_snap = observe_git_snapshot(&base, SnapshotOptions::default()).await?;
    if main_snap.is_none() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "项目根目录不是有效的 Git 仓库",
        ));
    }

    let initial_inspection = inspect_task_worktree(
        &base,
        task_id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: true,
        },
    )
    .await?;
    if is_owned && initial_inspection.ahead_commits == 0 && !initial_inspection.dirty {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前沙箱相对目标分支没有代码改动可合入",
        ));
    }

    let base_for_lock = base.clone();
    let wt_for_lock = wt.clone();
    let task_id_owned = task_id.to_string();
    let branch_for_lock = branch.clone();
    let commit_msg_for_lock = commit_message.clone();
    let remote_for_lock = remote_name.clone();
    let opt_target_branch = opts.target_branch.clone();
    let opt_active_task_ids = opts.active_task_ids.clone();
    let state_for_lock = state.clone();

    // Serialize conflict pre-check (against ephemeral snapshot BEFORE mutating branch HEAD),
    // final commit/squash, and target merge under the main repo write lock.
    let (target_branch, landed_hash, final_inspection) = with_code_root_lock(
        &base,
        CodeRootLockMode::Write,
        lock_owner("delivery:merge", task_id),
        None,
        move |_lease| async move {
            let locked_main_snap =
                observe_git_snapshot(&base_for_lock, SnapshotOptions::default()).await?;
            let Some(locked_main_snap) = locked_main_snap else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "项目根目录不是有效的 Git 仓库",
                ));
            };

            let raw_target = if let Some(tb) = opt_target_branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                tb.to_string()
            } else if let Some(bb) = state_for_lock
                .worktree
                .base_branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                bb.to_string()
            } else if let Some(def) =
                resolve_default_base_branch(&base_for_lock, "origin", true).await?
            {
                def
            } else {
                exec_git_default(&base_for_lock, &["rev-parse", "--abbrev-ref", "HEAD"])
                    .await
                    .map(|r| r.stdout_lossy().trim().to_string())
                    .unwrap_or_default()
            };
            let target_branch = validate_git_branch_name(&raw_target)?;

            if target_branch == branch_for_lock {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!(
                        "目标分支与当前任务分支相同（{branch_for_lock}），请使用「整理提交 / 推送」或选择其他目标分支"
                    ),
                ));
            }

            let mut wt_inspection = inspect_task_worktree(
                &base_for_lock,
                &task_id_owned,
                InspectTaskWorktreeOptions {
                    sync_index: false,
                    fresh: true,
                },
            )
            .await?;

            let target_local_ref = format!("refs/heads/{target_branch}");
            let target_remote_ref = format!("refs/remotes/{remote_for_lock}/{target_branch}");
            let target_local_tip = rev_parse_commit(&base_for_lock, &target_local_ref).await;
            let target_remote_tip = if target_local_tip.is_none() {
                rev_parse_commit(&base_for_lock, &target_remote_ref).await
            } else {
                None
            };
            let target_ref_for_diff = if target_local_tip.is_some() {
                target_local_ref
            } else if target_remote_tip.is_some() {
                target_remote_ref
            } else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    format!("未找到目标分支 {target_branch}"),
                ));
            };

            // Build an ephemeral read-only snapshot of the worktree (including uncommitted edits)
            // so conflict pre-flight runs WITHOUT mutating the branch HEAD on failure.
            let preflight_right_ref = if wt_inspection.dirty {
                capture_working_tree_tree_oid(
                    &wt_for_lock,
                    "HEAD",
                    CaptureWorkingTreeOptions {
                        strict: true,
                        ..Default::default()
                    },
                )
                .await?
            } else {
                rev_parse_commit(&wt_for_lock, "HEAD")
                    .await
                    .unwrap_or_else(|| branch_for_lock.clone())
            };
            if !wt_inspection.dirty
                && !preflight_right_ref.is_empty()
                && is_ancestor_commit(&base_for_lock, &preflight_right_ref, &target_ref_for_diff)
                    .await
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("当前分支相对 {target_branch} 没有新的代码改动可合入"),
                ));
            }

            // Locate where `target_branch` is currently checked out (State A / B / C); fail closed if topology cannot be read.
            let worktrees = list_git_worktrees(&base_for_lock, true).await?;
            let target_wt = worktrees
                .into_iter()
                .find(|w| {
                    !(w.prunable && w.missing) && w.branch.as_deref() == Some(target_branch.as_str())
                });

            if target_wt.as_ref().is_some_and(|w| w.is_main) && locked_main_snap.dirty {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    format!(
                        "主仓库当前正检出 {target_branch} 且存在未提交改动，请先清理或暂存主仓库后再合入"
                    ),
                ));
            }

            if let Some(ref tw) = target_wt
                && !tw.is_main
            {
                let idx = read_task_index(&base_for_lock)?;
                let occupant_task = idx.tasks.iter().find(|t| {
                    t.worktree_path
                        .as_deref()
                        .and_then(|p| canonical_root(Path::new(p)).ok())
                        .map(|p| p.to_string_lossy().into_owned())
                        .as_deref()
                        == Some(tw.path.as_str())
                });
                if let Some(occ) = occupant_task
                    && opt_active_task_ids
                        .as_ref()
                        .is_some_and(|ids| ids.contains(&occ.id))
                {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Conflict,
                        format!(
                            "目标分支 {target_branch} 正在被运行中的任务「{}」使用，请等待其完成后再合入",
                            occ.title
                        ),
                    ));
                }
                let other_dirty = observe_git_dirty_status(&tw.path).await.ok().flatten();
                if other_dirty.as_ref().is_some_and(|d| d.dirty) {
                    let who = match occupant_task {
                        Some(occ) => format!("任务「{}」", occ.title),
                        None => tw.path.clone(),
                    };
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Conflict,
                        format!(
                            "目标分支 {target_branch} 所在工作区（{who}）存在未提交改动，请先清理后再合入"
                        ),
                    ));
                }
            }

            let pre_conflict = inspect_merge_tree_conflict(
                &base_for_lock,
                MergeTreeConflictOptions {
                    left_ref: target_ref_for_diff.clone(),
                    right_ref: preflight_right_ref,
                    base_ref: None,
                },
            )
            .await?;
            if !pre_conflict.unavailable && !pre_conflict.clean {
                let file_hint = if !pre_conflict.conflict_files.is_empty() {
                    let sample = pre_conflict
                        .conflict_files
                        .iter()
                        .take(6)
                        .cloned()
                        .collect::<Vec<_>>()
                        .join(", ");
                    let suffix = if pre_conflict.conflict_files.len() > 6 {
                        format!(" 等共 {} 个", pre_conflict.conflict_files.len())
                    } else {
                        String::new()
                    };
                    format!("（冲突文件：{sample}{suffix}）")
                } else {
                    String::new()
                };
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    format!(
                        "合入 {target_branch} 存在冲突{file_hint}，未改写当前任务分支。建议先同步 {target_branch} 并在对话中让 Agent 解决冲突。"
                    ),
                ));
            }

            // Only commit unstaged edits AFTER all pre-flight checks pass; fail loudly on git commit errors (e.g. GPG signing).
            if wt_inspection.dirty {
                commit_task_wip_checkpoint(
                    &base_for_lock,
                    &task_id_owned,
                    "final",
                    CommitTaskWipCheckpointOptions {
                        throw_on_error: true,
                        ..Default::default()
                    },
                )
                .await?;
                let post_wip_dirty = observe_git_dirty_status(&wt_for_lock).await?;
                if post_wip_dirty.as_ref().is_some_and(|d| d.dirty) {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "工作区仍存在未提交改动，已中止合入以防止数据丢失",
                    ));
                }
                wt_inspection = inspect_task_worktree(
                    &base_for_lock,
                    &task_id_owned,
                    InspectTaskWorktreeOptions {
                        sync_index: false,
                        fresh: true,
                    },
                )
                .await?;
            }

            if let Some(task_head_before_squash) = rev_parse_commit(&wt_for_lock, "HEAD").await
                && is_ancestor_commit(&base_for_lock, &task_head_before_squash, &target_ref_for_diff)
                    .await
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("当前分支相对 {target_branch} 没有新的代码改动可合入"),
                ));
            }

            let task_head_oid = squash_worktree_for_delivery(
                &wt_for_lock,
                &task_id_owned,
                &state_for_lock,
                wt_inspection.base_head.as_deref(),
                &commit_msg_for_lock,
                &remote_for_lock,
            )
            .await?;

            let landed_hash = match target_wt {
                None => {
                    // State A: target_branch is not checked out anywhere — atomic object-layer merge.
                    let merged = merge_into_unchecked_out_branch(
                        &base_for_lock,
                        MergeIntoUncheckedOutBranchOptions {
                            target_branch: target_branch.clone(),
                            task_head_oid,
                            commit_message: commit_msg_for_lock.clone(),
                            remote: Some(remote_for_lock.clone()),
                            fallback_worktree_path: Some(
                                wt_for_lock.to_string_lossy().into_owned(),
                            ),
                            task_id: Some(task_id_owned.clone()),
                        },
                    )
                    .await?;
                    merged.landed_hash
                }
                Some(ref tw) if tw.is_main => {
                    // State B: target_branch is checked out in main workspace.
                    merge_into_checked_out_dir(
                        &base_for_lock,
                        &branch_for_lock,
                        &target_branch,
                        &commit_msg_for_lock,
                        &task_head_oid,
                        true,
                    )
                    .await?
                }
                Some(tw) => {
                    // State C: target_branch is checked out in another clean, idle worktree.
                    let target_wt_path = Path::new(&tw.path).to_path_buf();
                    let target_wt_path_inner = target_wt_path.clone();
                    let tb_clone = target_branch.clone();
                    let br_clone = branch_for_lock.clone();
                    let msg_clone = commit_msg_for_lock.clone();
                    with_code_root_lock(
                        &target_wt_path,
                        CodeRootLockMode::Write,
                        lock_owner("delivery:merge-target-wt", &task_id_owned),
                        None,
                        move |_wt_lease| async move {
                            merge_into_checked_out_dir(
                                &target_wt_path_inner,
                                &br_clone,
                                &tb_clone,
                                &msg_clone,
                                &task_head_oid,
                                false,
                            )
                            .await
                        },
                    )
                    .await?
                }
            };

            Ok((target_branch, landed_hash, wt_inspection))
        },
    )
    .await?;

    let landed_code_tree_hash =
        compute_commit_content_tree_fingerprint(&base, &landed_hash).await?;
    let mut delivery = TaskDeliveryState {
        delivered_at: now_millis_i64(),
        mode: TaskDeliveryMode::LocalMerge,
        commit_hash: Some(landed_hash.clone()),
        short_hash: Some(short_hash(&landed_hash)),
        commit_message: Some(commit_message),
        target_branch: Some(target_branch.clone()),
        files_count: Some(final_inspection.diff_stats.files_changed),
        code_tree_hash: landed_code_tree_hash,
        pushed_to_remote: None,
        push_remote: None,
        pushed_at: None,
        push_error: None,
        pr: None,
    };

    // Cleanup: spawn branches are removed automatically; attached user branches are preserved unless explicitly requested.
    let should_delete_source_branch = is_owned || opts.delete_source_branch;
    cleanup_task_worktree(
        &base,
        task_id,
        CleanupTaskWorktreeOptions {
            force: true,
            delete_branch: should_delete_source_branch,
            allow_delete_unowned_branch: opts.delete_source_branch,
            ..Default::default()
        },
    )
    .await?;
    record_task_delivery(
        &base,
        task_id,
        delivery.clone(),
        RecordTaskDeliveryOptions {
            close_task: true,
            clear_worktree: true,
            preserve_branch: Some(!should_delete_source_branch),
            ..Default::default()
        },
    )
    .await?;

    if opts.push && !target_branch.is_empty() {
        let push_res: MangosteenResult<()> = async {
            let remote_url = get_git_remote_url(&base, &remote_name).await?;
            if remote_url.is_none() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("未配置远程仓库 {remote_name}，无法执行推送"),
                ));
            }
            let base_p = base.clone();
            let tb_p = target_branch.clone();
            let rm_p = remote_name.clone();
            with_code_root_lock(
                &base,
                CodeRootLockMode::Read,
                lock_owner("delivery:push", task_id),
                None,
                move |_lease| async move {
                    push_branch_to_remote(
                        &base_p,
                        &tb_p,
                        &rm_p,
                        PushBranchOptions {
                            force_with_lease: false,
                            commit_hash: None,
                        },
                    )
                    .await
                },
            )
            .await
        }
        .await;

        match push_res {
            Ok(()) => {
                delivery.pushed_to_remote = Some(true);
                delivery.push_remote = Some(remote_name.clone());
                delivery.pushed_at = Some(now_millis_i64());
                delivery.push_error = None;
            }
            Err(err) => {
                delivery.pushed_to_remote = Some(false);
                delivery.push_remote = Some(remote_name.clone());
                delivery.push_error = Some(sanitize_output(&err.message, 600).text);
            }
        }
        record_task_delivery(
            &base,
            task_id,
            delivery.clone(),
            RecordTaskDeliveryOptions {
                close_task: true,
                clear_worktree: true,
                preserve_branch: Some(!should_delete_source_branch),
                ..Default::default()
            },
        )
        .await?;
    }

    let cascade_results = cascade_fast_forward_clean_worktrees(
        &base,
        CascadeFastForwardOptions {
            exclude_task_id: Some(task_id.to_string()),
            target_branch: Some(target_branch.clone()),
            target_ref: Some(format!("refs/heads/{target_branch}")),
            target_head: Some(landed_hash),
            active_task_ids: opts.active_task_ids,
        },
    )
    .await?;

    Ok(MergeTaskToMainResult {
        delivery,
        cascade_results,
    })
}

// ---------------------------------------------------------------------------
// commit_task_attached_branch
// ---------------------------------------------------------------------------

/// Direct commit & optional non-force push delivery for tasks attached to an existing branch:
/// squashes only this task's unpushed WIP commits on top of the existing branch history,
/// optionally pushes to origin, and releases the physical worktree while keeping the branch ref intact.
pub async fn commit_task_attached_branch(
    project_root: &Path,
    task_id: &str,
    opts: CommitTaskAttachedBranchOptions,
) -> MangosteenResult<CommitTaskAttachedBranchResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持分支提交操作",
        ));
    }
    let state = read_task_state(&base, task_id)?;
    let (Some(wt_path_str), Some(branch)) = (
        state.worktree.path.as_deref(),
        state.worktree.branch.clone(),
    ) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    };
    if !state.worktree.enabled || !Path::new(wt_path_str).exists() || branch.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    }

    let remote_name = if opts.push || opts.remote.is_some() {
        let raw = opts
            .remote
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("origin");
        validate_git_remote_name(raw)?
    } else {
        "origin".to_string()
    };

    let wt = canonical_root(Path::new(wt_path_str))?;
    let commit_message = {
        let preferred = opts
            .commit_message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let fallback_title = (!state.title.trim().is_empty()).then_some(state.title.trim());
        preferred
            .or(fallback_title)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("Task {task_id}"))
    };

    // Fail loudly if git commit fails (e.g. GPG signing failure) so worktree is NEVER cleaned with dirty edits.
    commit_task_wip_checkpoint(
        &base,
        task_id,
        "final",
        CommitTaskWipCheckpointOptions {
            throw_on_error: true,
            ..Default::default()
        },
    )
    .await?;

    let inspection = inspect_task_worktree(
        &base,
        task_id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: false,
        },
    )
    .await?;
    if inspection.dirty {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "工作区仍存在未提交改动，已保留 Worktree 以防止改动丢失",
        ));
    }
    if inspection.ahead_commits == 0 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前分支工作区没有新的改动可整理提交",
        ));
    }

    let head_hash = squash_worktree_for_delivery(
        &wt,
        task_id,
        &state,
        inspection.base_head.as_deref(),
        &commit_message,
        &remote_name,
    )
    .await?;

    // Verify the branch ref actually contains the new commit and the worktree has zero pending edits
    // before recording delivery or releasing the worktree directory.
    let branch_ref = format!("refs/heads/{branch}");
    let (post_dirty, branch_ref_tip) = tokio::join!(
        observe_git_dirty_status(&wt),
        rev_parse_commit(&base, &branch_ref)
    );
    let post_dirty = post_dirty?;
    if post_dirty.as_ref().is_some_and(|d| d.dirty) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "整理提交后工作区仍存在未提交改动，已保留 Worktree 以防止改动丢失",
        ));
    }
    if branch_ref_tip.as_deref() != Some(head_hash.as_str()) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("目标分支 {branch} 未包含已整理提交，已中止释放 Worktree"),
        ));
    }
    if state.worktree.base_head.as_deref() == Some(head_hash.as_str()) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "未能生成新的交付提交，已保留 Worktree 以防止改动丢失",
        ));
    }

    let committed_code_tree_hash = compute_commit_content_tree_fingerprint(&base, &head_hash)
        .await?
        .or(inspection.code_tree_hash);

    let mut delivery = TaskDeliveryState {
        delivered_at: now_millis_i64(),
        mode: TaskDeliveryMode::BranchCommit,
        commit_hash: Some(head_hash.clone()),
        short_hash: Some(short_hash(&head_hash)),
        commit_message: Some(commit_message),
        target_branch: Some(branch.clone()),
        files_count: Some(inspection.diff_stats.files_changed),
        code_tree_hash: committed_code_tree_hash,
        pushed_to_remote: None,
        push_remote: None,
        pushed_at: None,
        push_error: None,
        pr: None,
    };

    if opts.push {
        let push_res: MangosteenResult<()> = async {
            let remote_url = get_git_remote_url(&base, &remote_name).await?;
            if remote_url.is_none() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("未配置远程仓库 {remote_name}，无法执行推送"),
                ));
            }
            let wt_p = wt.clone();
            let br_p = branch.clone();
            let rm_p = remote_name.clone();
            with_code_root_lock(
                &wt,
                CodeRootLockMode::Read,
                lock_owner("delivery:push-branch", task_id),
                None,
                move |_lease| async move {
                    push_branch_to_remote(
                        &wt_p,
                        &br_p,
                        &rm_p,
                        PushBranchOptions {
                            force_with_lease: false,
                            commit_hash: None,
                        },
                    )
                    .await
                },
            )
            .await
        }
        .await;

        match push_res {
            Ok(()) => {
                delivery.pushed_to_remote = Some(true);
                delivery.push_remote = Some(remote_name.clone());
                delivery.pushed_at = Some(now_millis_i64());
                delivery.push_error = None;
            }
            Err(err) => {
                delivery.pushed_to_remote = Some(false);
                delivery.push_remote = Some(remote_name.clone());
                delivery.push_error = Some(sanitize_output(&err.message, 600).text);
            }
        }
    }

    let release = opts.release_local_worktree.unwrap_or(true);
    if release {
        cleanup_task_worktree(
            &base,
            task_id,
            CleanupTaskWorktreeOptions {
                force: true,
                delete_branch: false,
                ..Default::default()
            },
        )
        .await?;
    }

    record_task_delivery(
        &base,
        task_id,
        delivery.clone(),
        RecordTaskDeliveryOptions {
            close_task: release,
            clear_worktree: release,
            preserve_branch: Some(true),
            // Advance baseHead when retaining the worktree so staged milestone commits are never
            // squashed away by subsequent delivery rounds on the same attached branch.
            advance_base_head: (!release).then_some(head_hash),
            diff_stats: (!release).then(TaskDiffStats::default),
            ..Default::default()
        },
    )
    .await?;

    Ok(CommitTaskAttachedBranchResult { delivery })
}

// ---------------------------------------------------------------------------
// push_task_delivery_to_remote
// ---------------------------------------------------------------------------

/// Pushes an already locally-merged or branch-committed task's target branch to the configured
/// Git remote (strictly non-force). Persists push success or failure on `task.delivery`.
pub async fn push_task_delivery_to_remote(
    project_root: &Path,
    task_id: &str,
    opts: PushTaskDeliveryOptions,
) -> MangosteenResult<PushTaskDeliveryResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持推送操作",
        ));
    }
    let state = read_task_state(&base, task_id)?;
    let Some(existing) = state.delivery.clone() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "仅已本地合入或已提交分支的任务支持推送到远端",
        ));
    };
    let Some(target_branch) = existing.target_branch.clone().filter(|s| !s.is_empty()) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "仅已本地合入或已提交分支的任务支持推送到远端",
        ));
    };
    if !matches!(
        existing.mode,
        TaskDeliveryMode::LocalMerge | TaskDeliveryMode::BranchCommit
    ) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "仅已本地合入或已提交分支的任务支持推送到远端",
        ));
    }

    if let Some(expected_hash) = opts
        .expected_commit_hash
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some(ref actual_hash) = existing.commit_hash
        && actual_hash != expected_hash
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::RevisionConflict,
            "该推送操作对应的交付提交已过期，请重新打开交付状态后再操作",
        ));
    }

    let remote_raw = opts
        .remote
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| existing.push_remote.as_deref().filter(|s| !s.is_empty()))
        .unwrap_or("origin");
    let remote_name = validate_git_remote_name(remote_raw)?;
    let remote_url = get_git_remote_url(&base, &remote_name).await?;
    if remote_url.is_none() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("未配置远程仓库 {remote_name}，无法执行推送"),
        ));
    }

    // Validate that the confirmed delivery commit is still the exact branch tip for branch_commit
    // (or still present in targetBranch history for local_merge) BEFORE touching the remote or overwriting pushError.
    {
        let base_pre = base.clone();
        let tb_pre = target_branch.clone();
        let existing_pre = existing.clone();
        with_code_root_lock(
            &base,
            CodeRootLockMode::Read,
            lock_owner("delivery:push-preflight", task_id),
            None,
            move |_lease| async move {
                let branch_ref = format!("refs/heads/{tb_pre}");
                let Some(branch_tip) = rev_parse_commit(&base_pre, &branch_ref).await else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::NotFound,
                        format!("本地分支 {tb_pre} 不存在，无法推送"),
                    ));
                };
                if existing_pre.mode == TaskDeliveryMode::BranchCommit
                    && let Some(ref commit_hash) = existing_pre.commit_hash
                    && branch_tip != *commit_hash
                {
                    let short = existing_pre
                        .short_hash
                        .clone()
                        .unwrap_or_else(|| short_hash(commit_hash));
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::RevisionConflict,
                        format!(
                            "分支 {tb_pre} 已包含后续新提交（当前交付为 {short}），已拒绝直接推送以防发布未整理 WIP；请先重新交付提交后再推送"
                        ),
                    ));
                } else if existing_pre.mode == TaskDeliveryMode::LocalMerge
                    && let Some(ref commit_hash) = existing_pre.commit_hash
                    && !is_ancestor_commit(&base_pre, commit_hash, &branch_tip).await
                {
                    let short = existing_pre
                        .short_hash
                        .clone()
                        .unwrap_or_else(|| short_hash(commit_hash));
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::RevisionConflict,
                        format!("目标分支 {tb_pre} 已不再包含原交付提交 {short}，已中止推送"),
                    ));
                }
                Ok(())
            },
        )
        .await?;
    }

    let pinned_commit = if existing.mode == TaskDeliveryMode::BranchCommit {
        existing.commit_hash.clone()
    } else {
        None
    };

    let push_res = {
        let base_p = base.clone();
        let tb_p = target_branch.clone();
        let rm_p = remote_name.clone();
        with_code_root_lock(
            &base,
            CodeRootLockMode::Read,
            lock_owner("delivery:push", task_id),
            None,
            move |_lease| async move {
                push_branch_to_remote(
                    &base_p,
                    &tb_p,
                    &rm_p,
                    PushBranchOptions {
                        force_with_lease: false,
                        commit_hash: pinned_commit,
                    },
                )
                .await
            },
        )
        .await
    };

    match push_res {
        Ok(()) => {
            let mut updated = existing;
            updated.pushed_to_remote = Some(true);
            updated.push_remote = Some(remote_name);
            updated.pushed_at = Some(now_millis_i64());
            updated.push_error = None;
            record_task_delivery(
                &base,
                task_id,
                updated.clone(),
                RecordTaskDeliveryOptions {
                    close_task: state.status == TaskStatus::Closed,
                    clear_worktree: false,
                    ..Default::default()
                },
            )
            .await?;
            Ok(PushTaskDeliveryResult { delivery: updated })
        }
        Err(err) => {
            let mut failed = existing;
            failed.pushed_to_remote = Some(false);
            failed.push_remote = Some(remote_name.clone());
            failed.push_error = Some(sanitize_output(&err.message, 600).text);
            let _ = record_task_delivery(
                &base,
                task_id,
                failed,
                RecordTaskDeliveryOptions {
                    close_task: state.status == TaskStatus::Closed,
                    clear_worktree: false,
                    ..Default::default()
                },
            )
            .await;
            Err(err)
        }
    }
}

// ---------------------------------------------------------------------------
// create_task_pr
// ---------------------------------------------------------------------------

/// Squashes worktree commits, pushes branch, and opens a GitHub PR.
/// Optionally releases the local worktree immediately if the user prefers.
pub async fn create_task_pr(
    project_root: &Path,
    task_id: &str,
    opts: CreateTaskPrOptions<'_>,
) -> MangosteenResult<CreateTaskPrResult> {
    let base = canonical_root(project_root)?;
    let project_meta = read_project_meta(&base)?;
    if is_general_workspace_meta(Some(&project_meta)) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持创建 PR 操作",
        ));
    }
    let state = read_task_state(&base, task_id)?;
    let (Some(wt_path_str), Some(branch)) = (
        state.worktree.path.as_deref(),
        state.worktree.branch.clone(),
    ) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    };
    if !state.worktree.enabled || !Path::new(wt_path_str).exists() || branch.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    }

    let remote = detect_remote_provider(&base, &project_meta).await;
    let Some(remote_repo) = remote
        .repo
        .filter(|_| remote.provider == Some(GitRemoteProvider::Github))
    else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "未检测到有效的 GitHub 远程仓库配置（其他托管平台请通过通用 MCP 操作 PR）",
        ));
    };

    let wt = canonical_root(Path::new(wt_path_str))?;
    let commit_message = {
        let preferred = opts
            .commit_message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let fallback_title = (!state.title.trim().is_empty()).then_some(state.title.trim());
        preferred
            .or(fallback_title)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("Task {task_id}"))
    };
    let pr_title = opts
        .pr_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&commit_message)
        .to_string();
    let explicit_pr_body = opts
        .pr_body
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let is_owned = is_task_owned_ephemeral_branch(&state.worktree);

    let base_branch = if let Some(b) = opts
        .base_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        b.to_string()
    } else if let Some(b) = state
        .worktree
        .base_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        b.to_string()
    } else if let Some(b) = project_meta
        .github
        .as_ref()
        .and_then(|g| g.default_base_branch.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        b.to_string()
    } else if let Some(b) = resolve_default_base_branch(&base, "origin", true).await? {
        b
    } else {
        "main".to_string()
    };

    commit_task_wip_checkpoint(
        &base,
        task_id,
        "pr",
        CommitTaskWipCheckpointOptions {
            throw_on_error: true,
            ..Default::default()
        },
    )
    .await?;

    let pre_pr_dirty = observe_git_dirty_status(&wt).await?;
    if pre_pr_dirty.as_ref().is_some_and(|d| d.dirty) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "工作区仍存在未提交改动，无法创建/更新 PR",
        ));
    }

    let inspection = inspect_task_worktree(
        &base,
        task_id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: false,
        },
    )
    .await?;
    if is_owned && inspection.ahead_commits == 0 && !inspection.dirty {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "当前沙箱没有可推送的代码改动",
        ));
    }

    let squash_base = inspection.base_head.clone();
    let head_hash = squash_worktree_for_delivery(
        &wt,
        task_id,
        &state,
        squash_base.as_deref(),
        &commit_message,
        "origin",
    )
    .await?;

    let mut default_create_body = format!("Created by Mangosteen for {task_id}.");
    if explicit_pr_body.is_none()
        && let Ok(obs) = observe_git_changes(
            &wt,
            ObserveGitChangesOptions {
                since_head: squash_base,
                include_diff: false,
                include_commits: false,
                ..Default::default()
            },
        )
        .await
    {
        let fallback =
            build_fallback_delivery_text(&pr_title, &obs.files, inspection.diff_stats, None);
        if !fallback.pr_body.trim().is_empty() {
            default_create_body = fallback.pr_body.trim().to_string();
        }
    }

    push_branch_to_remote(
        &wt,
        &branch,
        "origin",
        PushBranchOptions {
            force_with_lease: is_owned,
            commit_hash: None,
        },
    )
    .await?;

    let created = create_or_update_github_pr(
        CreateOrUpdateGitHubPrInput {
            root: &wt,
            repo: &remote_repo,
            head_branch: &branch,
            base_branch: &base_branch,
            title: &pr_title,
            body: explicit_pr_body.as_deref(),
            default_create_body: Some(&default_create_body),
        },
        opts.github_deps,
    )
    .await?;

    let pr = TaskPrLink {
        provider: GitRemoteProvider::Github,
        repo: remote_repo,
        number: created.pr.number,
        provider_id: created.pr.provider_id,
        url: created.pr.url,
        title: if created.pr.title.is_empty() {
            pr_title
        } else {
            created.pr.title
        },
        head_branch: branch,
        base_branch: base_branch.clone(),
        state: PrState::Open,
        merged_at: None,
        merge_commit: None,
        head_ref_oid: None,
        ci_status: None,
        ci_failed_names: None,
        last_synced_at: now_millis_i64(),
    };

    let delivery = TaskDeliveryState {
        delivered_at: now_millis_i64(),
        mode: TaskDeliveryMode::Pr,
        commit_hash: Some(head_hash.clone()),
        short_hash: Some(short_hash(&head_hash)),
        commit_message: Some(commit_message),
        target_branch: Some(base_branch),
        files_count: Some(inspection.diff_stats.files_changed),
        code_tree_hash: inspection.code_tree_hash.clone(),
        pushed_to_remote: None,
        push_remote: None,
        pushed_at: None,
        push_error: None,
        pr: Some(pr.clone()),
    };

    if opts.release_local_worktree {
        cleanup_task_worktree(
            &base,
            task_id,
            CleanupTaskWorktreeOptions {
                force: true,
                delete_branch: false,
                ..Default::default()
            },
        )
        .await?;
    }

    record_task_delivery(
        &base,
        task_id,
        delivery.clone(),
        RecordTaskDeliveryOptions {
            close_task: false,
            clear_worktree: opts.release_local_worktree,
            clear_attention: ClearAttentionRule::Always,
            ..Default::default()
        },
    )
    .await?;

    let stats_to_record = if opts.release_local_worktree {
        TaskDiffStats::default()
    } else {
        inspection.diff_stats
    };
    let _ = update_task_index_diff_stats(
        &base,
        task_id,
        stats_to_record,
        UpdateIndexDiffStatsOptions {
            current_code_tree_hash: Some(inspection.code_tree_hash),
            ..Default::default()
        },
    )
    .await;

    Ok(CreateTaskPrResult { delivery, pr })
}

// ---------------------------------------------------------------------------
// sync_task_pr_status (fail-closed merged-PR cleanup protection)
// ---------------------------------------------------------------------------

fn is_legacy_pr_ci_attention_reason(reason: Option<&str>, pr_number: Option<u64>) -> bool {
    let Some(reason) = reason else {
        return false;
    };
    if let Some(num) = pr_number {
        return reason.starts_with(&format!("PR #{num} 远端 CI 失败"));
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^PR #\d+ 远端 CI 失败").unwrap())
        .is_match(reason)
}

fn pr_meaningfully_changed(prev: &TaskPrLink, next: &TaskPrLink) -> bool {
    let prev_failed = prev.ci_failed_names.as_deref().unwrap_or(&[]);
    let next_failed = next.ci_failed_names.as_deref().unwrap_or(&[]);
    prev.state != next.state
        || prev.merged_at != next.merged_at
        || prev.merge_commit != next.merge_commit
        || prev.head_ref_oid != next.head_ref_oid
        || prev.ci_status != next.ci_status
        || prev_failed != next_failed
}

struct SafeCleanupOutcome {
    cleaned: bool,
    retain_reason: Option<PrWorktreeRetainReason>,
}

/// Syncs PR state from GitHub; if merged, safely cleans up the local
/// worktree & branch and closes the task only when local edits cannot be lost.
/// Both manual and background sync share the same fail-closed protection by default.
pub async fn sync_task_pr_status(
    project_root: &Path,
    task_id: &str,
    opts: SyncTaskPrStatusOptions<'_>,
) -> MangosteenResult<SyncTaskPrStatusResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持同步 PR 状态",
        ));
    }
    let state = read_task_state(&base, task_id)?;
    let Some(existing_delivery) = state.delivery.clone() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务尚未关联 PR",
        ));
    };
    let Some(existing_pr) = existing_delivery.pr.clone() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务尚未关联 PR",
        ));
    };

    if existing_pr.provider != GitRemoteProvider::Github {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CapabilityUnsupported,
            "仅内置支持 GitHub PR 状态同步；其他托管平台请通过通用 MCP 查询",
        ));
    }

    let view = view_github_pr(
        &base,
        &existing_pr.repo,
        existing_pr.number,
        opts.github_deps,
    )
    .await?;
    let updated_pr = TaskPrLink {
        provider: existing_pr.provider,
        repo: existing_pr.repo.clone(),
        number: existing_pr.number,
        provider_id: existing_pr.provider_id,
        url: existing_pr.url.clone(),
        title: existing_pr.title.clone(),
        head_branch: existing_pr.head_branch.clone(),
        base_branch: existing_pr.base_branch.clone(),
        state: view.state,
        merged_at: view.merged_at,
        merge_commit: view.merge_commit,
        head_ref_oid: view
            .head_ref_oid
            .or_else(|| existing_pr.head_ref_oid.clone()),
        ci_status: view.ci_status.or(existing_pr.ci_status),
        ci_failed_names: view.ci_failed_names,
        last_synced_at: now_millis_i64(),
    };

    let merged = updated_pr.state == PrState::Merged;
    let mut cleaned_worktree = false;
    let mut retained_worktree = false;
    let mut retain_reason: Option<PrWorktreeRetainReason> = None;

    if merged {
        let latest_state = read_task_state(&base, task_id)?;
        let has_worktree =
            latest_state.worktree.path.is_some() || latest_state.worktree.branch.is_some();
        let force_discard = opts.force_discard_worktree;
        let is_task_busy_flag = opts.is_task_busy;
        let check_task_busy = opts.check_task_busy.clone();
        let make_is_busy_now = |base_dir: std::path::PathBuf, tid: String| {
            let check_cb = check_task_busy.clone();
            move || -> bool {
                if is_task_busy_flag {
                    return true;
                }
                if let Some(ref cb) = check_cb
                    && cb()
                {
                    return true;
                }
                read_task_state(&base_dir, &tid)
                    .map(|s| {
                        s.messages.iter().any(|m| {
                            m.delegation
                                .as_ref()
                                .is_some_and(|d| d.status == RunStatus::Running)
                        })
                    })
                    .unwrap_or(false)
            }
        };

        if has_worktree && force_discard {
            let cleaned_flag = Arc::new(AtomicBool::new(false));
            let cleaned_flag_inner = Arc::clone(&cleaned_flag);
            let base_owned = base.clone();
            let tid_owned = task_id.to_string();
            let is_busy_now = make_is_busy_now(base.clone(), task_id.to_string());
            let work: BoxCleanupFuture = Box::pin(async move {
                if is_busy_now() {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::RevisionConflict,
                        "当前任务正在运行，无法强制清理 Worktree",
                    ));
                }
                let cleanup = cleanup_task_worktree(
                    &base_owned,
                    &tid_owned,
                    CleanupTaskWorktreeOptions {
                        force: true,
                        delete_branch: true,
                        ..Default::default()
                    },
                )
                .await?;
                cleaned_flag_inner.store(cleanup.cleaned, Ordering::SeqCst);
                Ok(())
            });
            match opts.with_cleanup_lock {
                Some(ref lock_fn) => lock_fn(work).await?,
                None => work.await?,
            }
            cleaned_worktree = cleaned_flag.load(Ordering::SeqCst);
        } else if has_worktree {
            let delivered_sha = latest_state
                .delivery
                .as_ref()
                .and_then(|d| d.commit_hash.clone())
                .or_else(|| updated_pr.head_ref_oid.clone());

            let outcome_slot = Arc::new(std::sync::Mutex::new(SafeCleanupOutcome {
                cleaned: false,
                retain_reason: None,
            }));
            let outcome_slot_inner = Arc::clone(&outcome_slot);
            let base_owned = base.clone();
            let tid_owned = task_id.to_string();
            let is_busy_now = make_is_busy_now(base.clone(), task_id.to_string());
            let latest_wt_branch = latest_state.worktree.branch.clone();
            let latest_wt_base_branch = latest_state.worktree.base_branch.clone();
            let wt_path_opt = latest_state.worktree.path.clone();

            let work_res: MangosteenResult<()> = {
                let work: BoxCleanupFuture = Box::pin(async move {
                    let evaluate_and_clean_safely = |parent_lease_id: Option<String>| {
                        let base_eval = base_owned.clone();
                        let tid_eval = tid_owned.clone();
                        let delivered_sha = delivered_sha.clone();
                        let latest_wt_branch = latest_wt_branch.clone();
                        let latest_wt_base_branch = latest_wt_base_branch.clone();
                        let busy_now = is_busy_now();
                        async move {
                            if busy_now {
                                return Ok(SafeCleanupOutcome {
                                    cleaned: false,
                                    retain_reason: Some(PrWorktreeRetainReason::TaskBusy),
                                });
                            }
                            let insp = match inspect_task_worktree(
                                &base_eval,
                                &tid_eval,
                                InspectTaskWorktreeOptions {
                                    sync_index: false,
                                    fresh: true,
                                },
                            )
                            .await
                            {
                                Ok(i) => i,
                                Err(_) => {
                                    return Ok(SafeCleanupOutcome {
                                        cleaned: false,
                                        retain_reason: Some(PrWorktreeRetainReason::GitUnreadable),
                                    });
                                }
                            };

                            if insp.exists {
                                // Fail-closed: if Git state or HEAD cannot be read reliably, keep the worktree.
                                if !insp.is_git_repo
                                    || insp.head.is_none()
                                    || insp.code_tree_hash.is_none()
                                {
                                    return Ok(SafeCleanupOutcome {
                                        cleaned: false,
                                        retain_reason: Some(PrWorktreeRetainReason::GitUnreadable),
                                    });
                                }
                                if insp.dirty {
                                    return Ok(SafeCleanupOutcome {
                                        cleaned: false,
                                        retain_reason: Some(
                                            PrWorktreeRetainReason::DirtyOrDiverged,
                                        ),
                                    });
                                }
                                if let Some(ref sha) = delivered_sha {
                                    if insp.head.as_deref() != Some(sha.as_str()) {
                                        return Ok(SafeCleanupOutcome {
                                            cleaned: false,
                                            retain_reason: Some(
                                                PrWorktreeRetainReason::DirtyOrDiverged,
                                            ),
                                        });
                                    }
                                } else if insp.has_unsaved_work {
                                    let landed = match (
                                        latest_wt_base_branch.as_deref(),
                                        latest_wt_branch.as_deref(),
                                    ) {
                                        (Some(bb), Some(br)) => {
                                            is_branch_content_landed(&base_eval, bb, br).await
                                        }
                                        _ => false,
                                    };
                                    if !landed {
                                        return Ok(SafeCleanupOutcome {
                                            cleaned: false,
                                            retain_reason: Some(
                                                PrWorktreeRetainReason::DirtyOrDiverged,
                                            ),
                                        });
                                    }
                                }
                            } else if let Some(ref br) = latest_wt_branch {
                                let branch_ref = format!("refs/heads/{br}");
                                let tip_res = exec_git_default(
                                    &base_eval,
                                    &["rev-parse", "--verify", &branch_ref],
                                )
                                .await
                                .ok();
                                let branch_tip = tip_res
                                    .filter(|r| r.code == 0)
                                    .map(|r| r.stdout_lossy().trim().to_string())
                                    .filter(|s| !s.is_empty());
                                let mut ref_missing = false;
                                if branch_tip.is_none() {
                                    let git_dir_res =
                                        exec_git_default(&base_eval, &["rev-parse", "--git-dir"])
                                            .await
                                            .ok();
                                    if !git_dir_res.is_some_and(|r| r.code == 0) {
                                        return Ok(SafeCleanupOutcome {
                                            cleaned: false,
                                            retain_reason: Some(
                                                PrWorktreeRetainReason::GitUnreadable,
                                            ),
                                        });
                                    }
                                    ref_missing = true;
                                }
                                if !ref_missing {
                                    let Some(tip) = branch_tip else {
                                        return Ok(SafeCleanupOutcome {
                                            cleaned: false,
                                            retain_reason: Some(
                                                PrWorktreeRetainReason::GitUnreadable,
                                            ),
                                        });
                                    };
                                    if let Some(ref sha) = delivered_sha {
                                        if tip != *sha {
                                            return Ok(SafeCleanupOutcome {
                                                cleaned: false,
                                                retain_reason: Some(
                                                    PrWorktreeRetainReason::DirtyOrDiverged,
                                                ),
                                            });
                                        }
                                    } else {
                                        let landed = match latest_wt_base_branch.as_deref() {
                                            Some(bb) => {
                                                is_branch_content_landed(&base_eval, bb, br).await
                                            }
                                            None => false,
                                        };
                                        if !landed {
                                            return Ok(SafeCleanupOutcome {
                                                cleaned: false,
                                                retain_reason: Some(
                                                    PrWorktreeRetainReason::DirtyOrDiverged,
                                                ),
                                            });
                                        }
                                    }
                                }
                            }

                            let cleanup = cleanup_task_worktree(
                                &base_eval,
                                &tid_eval,
                                CleanupTaskWorktreeOptions {
                                    force: true,
                                    delete_branch: true,
                                    parent_lease_id,
                                    ..Default::default()
                                },
                            )
                            .await?;
                            Ok(SafeCleanupOutcome {
                                cleaned: cleanup.cleaned,
                                retain_reason: None,
                            })
                        }
                    };

                    let outcome = if let Some(ref wt_path) = wt_path_opt
                        && Path::new(wt_path).exists()
                    {
                        match with_code_root_lock(
                            wt_path,
                            CodeRootLockMode::Write,
                            lock_owner("delivery:sync-pr-cleanup", &tid_owned),
                            None,
                            |lease| {
                                let lease_id = lease.id.clone();
                                evaluate_and_clean_safely(Some(lease_id))
                            },
                        )
                        .await
                        {
                            Ok(o) => o,
                            Err(err) if err.code == MangosteenErrorCode::RevisionConflict => {
                                SafeCleanupOutcome {
                                    cleaned: false,
                                    retain_reason: Some(PrWorktreeRetainReason::WorktreeLocked),
                                }
                            }
                            Err(err) => return Err(err),
                        }
                    } else {
                        evaluate_and_clean_safely(None).await?
                    };

                    *outcome_slot_inner.lock().unwrap_or_else(|e| e.into_inner()) = outcome;
                    Ok(())
                });

                match opts.with_cleanup_lock {
                    Some(ref lock_fn) => lock_fn(work).await,
                    None => work.await,
                }
            };

            let outcome = match work_res {
                Ok(()) => {
                    let g = outcome_slot.lock().unwrap_or_else(|e| e.into_inner());
                    SafeCleanupOutcome {
                        cleaned: g.cleaned,
                        retain_reason: g.retain_reason,
                    }
                }
                Err(err)
                    if matches!(
                        err.code,
                        MangosteenErrorCode::AlreadyRunning | MangosteenErrorCode::Conflict
                    ) =>
                {
                    SafeCleanupOutcome {
                        cleaned: false,
                        retain_reason: Some(PrWorktreeRetainReason::TaskBusy),
                    }
                }
                Err(err) => return Err(err),
            };

            cleaned_worktree = outcome.cleaned;
            if let Some(reason) = outcome.retain_reason {
                retained_worktree = true;
                retain_reason = Some(reason);
                let retain_message = match reason {
                    PrWorktreeRetainReason::TaskBusy | PrWorktreeRetainReason::WorktreeLocked => {
                        format!(
                            "远端 PR #{} 已合并，但当前任务或 Worktree 正在执行中，已为你保留工作区供确认。",
                            updated_pr.number
                        )
                    }
                    PrWorktreeRetainReason::GitUnreadable => {
                        format!(
                            "远端 PR #{} 已合并，但未能安全读取本地 Worktree Git 状态，已为你保留工作区供确认。",
                            updated_pr.number
                        )
                    }
                    PrWorktreeRetainReason::DirtyOrDiverged => {
                        format!(
                            "远端 PR #{} 已合并，但本地 Worktree 存在未提交改动或新提交，已为你保留工作区供确认。",
                            updated_pr.number
                        )
                    }
                };
                let mut msg = AppendTaskMessageInput::new(TaskMessageRole::System, retain_message);
                msg.preserve_updated_at = true;
                append_task_message(&base, task_id, msg, None).await?;
            }
        }
    }

    let pr_changed = pr_meaningfully_changed(&existing_pr, &updated_pr);
    let attention_cleared_flag = Arc::new(AtomicBool::new(false));
    let attention_cleared_cb = Arc::clone(&attention_cleared_flag);
    let pr_num = updated_pr.number;

    let mut next_delivery = existing_delivery;
    next_delivery.pr = Some(updated_pr.clone());

    record_task_delivery(
        &base,
        task_id,
        next_delivery,
        RecordTaskDeliveryOptions {
            close_task: merged && !retained_worktree,
            clear_worktree: merged && cleaned_worktree,
            clear_attention: ClearAttentionRule::when(move |current_reason| {
                if is_legacy_pr_ci_attention_reason(current_reason, Some(pr_num)) {
                    attention_cleared_cb.store(true, Ordering::SeqCst);
                    true
                } else {
                    false
                }
            }),
            preserve_updated_at: true,
            ..Default::default()
        },
    )
    .await?;

    let attention_cleared = attention_cleared_flag.load(Ordering::SeqCst);

    Ok(SyncTaskPrStatusResult {
        pr: updated_pr,
        merged,
        cleaned_worktree,
        pr_changed,
        attention_cleared: attention_cleared.then_some(true),
        retained_worktree: retained_worktree.then_some(true),
        retain_reason: if retained_worktree {
            retain_reason
        } else {
            None
        },
    })
}
