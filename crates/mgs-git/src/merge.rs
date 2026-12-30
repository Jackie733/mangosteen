//! Ancestry checks, in-memory `merge-tree` conflict detection, squash-merge content landed
//! detection, and object-layer merges into unchecked-out branches.
//!
//! Mirrors `src/core/git/merge.ts`.

use std::collections::BTreeSet;
use std::path::Path;

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};

use crate::branches::{list_git_worktrees, read_current_git_branch};
use crate::commands::{
    exec_git, exec_git_default, is_excluded_git_path, resolve_git_commit_env_async,
    rev_parse_commit,
};
use crate::gix_fast;
use crate::util::{
    canonical_root, is_full_oid, is_valid_git_ref_name, is_valid_oid, sanitize_output,
    validate_git_branch_name, validate_git_remote_name,
};

const ZERO_OID: &str = "0000000000000000000000000000000000000000";

fn parse_merge_tree_conflict_files(stdout: &[u8]) -> Vec<String> {
    let raw = String::from_utf8_lossy(stdout);
    let set: BTreeSet<String> = raw
        .split('\0')
        .skip(1)
        .map(str::trim)
        .filter(|s| !is_excluded_git_path(s, &[]))
        .map(str::to_string)
        .collect();
    set.into_iter().collect()
}

/// Returns true if `ancestor` is an ancestor of `descendant` (`gix`-accelerated with CLI fallback).
pub async fn is_ancestor_commit(
    repo_dir: impl AsRef<Path>,
    ancestor: &str,
    descendant: &str,
) -> bool {
    if ancestor.is_empty()
        || descendant.is_empty()
        || ancestor.starts_with('-')
        || descendant.starts_with('-')
    {
        return false;
    }
    let dir = repo_dir.as_ref();
    if let Some(ans) = gix_fast::is_ancestor_commit(dir, ancestor, descendant) {
        return ans;
    }
    matches!(
        exec_git_default(dir, &["merge-base", "--is-ancestor", ancestor, descendant]).await,
        Ok(r) if r.code == 0
    )
}

/// Returns true when merge commits exist in `from_ref..to_ref` (fails closed returning `true` on error).
pub async fn has_merge_commits_between(
    repo_dir: impl AsRef<Path>,
    from_ref: &str,
    to_ref: &str,
) -> bool {
    if !is_valid_git_ref_name(from_ref) || !is_valid_git_ref_name(to_ref) {
        return true;
    }
    let dir = repo_dir.as_ref();
    if let Some(ans) = gix_fast::has_merge_commits_between(dir, from_ref, to_ref) {
        return ans;
    }
    let range = format!("{from_ref}..{to_ref}");
    match exec_git_default(dir, &["rev-list", "--merges", "--count", &range]).await {
        Ok(r) if r.code == 0 => r.stdout_lossy().trim().parse::<u64>().unwrap_or(1) > 0,
        _ => true,
    }
}

#[derive(Debug, Clone)]
pub struct MergeTreeConflictOptions {
    pub base_ref: Option<String>,
    pub left_ref: String,
    pub right_ref: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeTreeConflictResult {
    pub clean: bool,
    pub conflict_files: Vec<String>,
    pub unavailable: bool,
}

/// Runs in-memory 3-way merge conflict detection via `git merge-tree --write-tree` (Git 2.38+)
/// without touching any working tree or index.
pub async fn inspect_merge_tree_conflict(
    repo_dir: impl AsRef<Path>,
    options: MergeTreeConflictOptions,
) -> MangosteenResult<MergeTreeConflictResult> {
    let base = canonical_root(repo_dir)?;
    let merge_base_arg = options
        .base_ref
        .as_deref()
        .map(|b| format!("--merge-base={b}"));
    let mut args = vec![
        "merge-tree",
        "--write-tree",
        "--name-only",
        "-z",
        "--no-messages",
    ];
    if let Some(ref mb) = merge_base_arg {
        args.push(mb.as_str());
    }
    args.push(options.left_ref.as_str());
    args.push(options.right_ref.as_str());

    match exec_git(&base, &args, 15_000, None, None).await {
        Ok(res) if res.code == 0 => Ok(MergeTreeConflictResult {
            clean: true,
            conflict_files: Vec::new(),
            unavailable: false,
        }),
        Ok(res) if res.code == 1 => {
            let files = parse_merge_tree_conflict_files(&res.stdout);
            if files.is_empty() {
                Ok(MergeTreeConflictResult {
                    clean: true,
                    conflict_files: Vec::new(),
                    unavailable: false,
                })
            } else {
                Ok(MergeTreeConflictResult {
                    clean: false,
                    conflict_files: files,
                    unavailable: false,
                })
            }
        }
        _ => Ok(MergeTreeConflictResult {
            clean: false,
            conflict_files: Vec::new(),
            unavailable: true,
        }),
    }
}

/// Checks whether all committed changes on `task_ref` have already landed in `target_ref`
/// (including squash-merged or cherry-picked PRs where commit SHAs differ) using in-memory
/// `git merge-tree --write-tree` without touching any working tree or index.
pub async fn is_branch_content_landed(
    repo_dir: impl AsRef<Path>,
    target_ref: &str,
    task_ref: &str,
) -> bool {
    if !is_valid_git_ref_name(target_ref) || !is_valid_git_ref_name(task_ref) {
        return false;
    }
    let Ok(base) = canonical_root(repo_dir) else {
        return false;
    };

    let target_tree = if let Some(oid) = gix_fast::rev_parse_tree(&base, target_ref) {
        oid
    } else {
        let spec = format!("{target_ref}^{{tree}}");
        let Ok(res) = exec_git(&base, &["rev-parse", &spec], 8_000, None, None).await else {
            return false;
        };
        if res.code != 0 {
            return false;
        }
        res.stdout_lossy().trim().to_string()
    };
    if !is_full_oid(&target_tree) {
        return false;
    }

    let Ok(merge_res) = exec_git(
        &base,
        &[
            "merge-tree",
            "--write-tree",
            "--no-messages",
            target_ref,
            task_ref,
        ],
        15_000,
        None,
        None,
    )
    .await
    else {
        return false;
    };
    if merge_res.code != 0 {
        return false;
    }
    let merged_tree = merge_res
        .stdout_lossy()
        .trim()
        .lines()
        .next()
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    merged_tree == target_tree
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UncheckedOutBranchMergeMode {
    FastForward,
    MergeTree,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UncheckedOutBranchMergeResult {
    pub landed_hash: String,
    pub mode: UncheckedOutBranchMergeMode,
    pub created_local_branch: bool,
}

#[derive(Debug, Clone)]
pub struct MergeIntoUncheckedOutBranchOptions {
    pub target_branch: String,
    pub task_head_oid: String,
    pub commit_message: String,
    pub remote: Option<String>,
    pub fallback_worktree_path: Option<String>,
    pub task_id: Option<String>,
}

/// Merges `task_head_oid` into a local branch that is NOT checked out in any worktree without
/// touching or switching the main working tree:
/// - Fast-forward: atomic CAS `git update-ref`
/// - 3-way merge: `git merge-tree --write-tree` + `git commit-tree` + CAS `git update-ref` (Git 2.38+)
pub async fn merge_into_unchecked_out_branch(
    repo_dir: impl AsRef<Path>,
    options: MergeIntoUncheckedOutBranchOptions,
) -> MangosteenResult<UncheckedOutBranchMergeResult> {
    let base = canonical_root(repo_dir)?;
    let safe_target = validate_git_branch_name(&options.target_branch)?;
    let remote_raw = options
        .remote
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("origin");
    let safe_remote = validate_git_remote_name(remote_raw)?;
    if !is_valid_oid(&options.task_head_oid) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的任务提交 SHA，无法执行合入",
        ));
    }

    let target_ref = format!("refs/heads/{safe_target}");
    let remote_ref = format!("refs/remotes/{safe_remote}/{safe_target}");
    let commit_env = resolve_git_commit_env_async(&base).await;

    // Fail-closed guard: never update a ref via object-layer update-ref if that branch is
    // currently checked out in the main checkout or any active worktree.
    let (current_main_branch, active_worktrees) = tokio::join!(
        read_current_git_branch(&base),
        list_git_worktrees(&base, true),
    );
    let current_main_branch = current_main_branch?;
    let active_worktrees = active_worktrees?;

    if current_main_branch.as_deref() == Some(safe_target.as_str())
        || active_worktrees.iter().any(|w| {
            w.branch.as_deref() == Some(safe_target.as_str()) && !(w.prunable && w.missing)
        })
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            format!(
                "目标分支 {safe_target} 当前已在工作区检出，拒绝通过对象层直接更新引用以避免工作区与 HEAD 脱节"
            ),
        ));
    }

    let local_tip = rev_parse_commit(&base, &target_ref).await;
    let remote_tip = if local_tip.is_none() {
        rev_parse_commit(&base, &remote_ref).await
    } else {
        None
    };
    let creating_local_branch = local_tip.is_none();
    let Some(old_target_oid) = local_tip.or_else(|| remote_tip.clone()) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到目标分支 {safe_target}（本地与 {safe_remote} 均不存在）"),
        ));
    };

    let expected_old = if creating_local_branch {
        ZERO_OID
    } else {
        old_target_oid.as_str()
    };

    let update_branch_ref_cas = |new_oid: String, reflog_msg: String| {
        let base_ref = base.clone();
        let target_ref = target_ref.clone();
        let safe_target = safe_target.clone();
        let safe_remote = safe_remote.clone();
        let expected_old = expected_old.to_string();
        let has_remote_tip = remote_tip.is_some();
        let commit_env = commit_env.clone();
        async move {
            let upd = exec_git(
                &base_ref,
                &[
                    "update-ref",
                    "-m",
                    &reflog_msg,
                    &target_ref,
                    &new_oid,
                    &expected_old,
                ],
                15_000,
                None,
                Some(&commit_env),
            )
            .await
            .map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    format!("目标分支 {safe_target} 在合入期间已发生变更，请重试合入：{e}"),
                )
            })?;
            if upd.code != 0 {
                let stderr = upd.stderr_lossy();
                let stdout = upd.stdout_lossy();
                let raw = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else {
                    stdout.trim()
                };
                let (detail, _) = sanitize_output(raw, 400);
                return Err(MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    format!(
                        "目标分支 {safe_target} 在合入期间已发生变更，请重试合入{}",
                        if detail.is_empty() {
                            String::new()
                        } else {
                            format!("：{detail}")
                        }
                    ),
                ));
            }
            if creating_local_branch && has_remote_tip {
                let upstream_flag = format!("--set-upstream-to={safe_remote}/{safe_target}");
                let _ = exec_git(
                    &base_ref,
                    &["branch", &upstream_flag, &safe_target],
                    10_000,
                    None,
                    Some(&commit_env),
                )
                .await;
            }
            Ok(())
        }
    };

    let task_label = options.task_id.as_deref().unwrap_or("task");

    // Path 1: Fast-forward via atomic CAS update-ref.
    if is_ancestor_commit(&base, &old_target_oid, &options.task_head_oid).await {
        update_branch_ref_cas(
            options.task_head_oid.clone(),
            format!("mangosteen: ff {task_label} -> {safe_target}"),
        )
        .await?;
        return Ok(UncheckedOutBranchMergeResult {
            landed_hash: options.task_head_oid,
            mode: UncheckedOutBranchMergeMode::FastForward,
            created_local_branch: creating_local_branch,
        });
    }

    // Path 2: In-memory 3-way merge using Git 2.38+ `merge-tree --write-tree` + `commit-tree`.
    let mt_res = exec_git(
        &base,
        &[
            "merge-tree",
            "--write-tree",
            "--name-only",
            "-z",
            "--no-messages",
            &old_target_oid,
            &options.task_head_oid,
        ],
        20_000,
        None,
        Some(&commit_env),
    )
    .await
    .map_err(|e| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("当前 Git 版本不支持对象层合入 {safe_target}（需要 Git >= 2.38）：{e}"),
        )
    })?;

    if mt_res.code == 0 {
        let stdout = mt_res.stdout_lossy();
        let tree_oid = stdout
            .split('\0')
            .next()
            .unwrap_or_default()
            .trim()
            .lines()
            .next()
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        if !is_full_oid(&tree_oid) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "对象层合并返回的 Tree OID 无效",
            ));
        }
        let msg = format!("{}\n", options.commit_message.trim());
        let commit_res = exec_git(
            &base,
            &[
                "commit-tree",
                &tree_oid,
                "-p",
                &old_target_oid,
                "-p",
                &options.task_head_oid,
                "-F",
                "-",
            ],
            15_000,
            Some(&msg),
            Some(&commit_env),
        )
        .await
        .map_err(|e| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("生成合入提交失败：{e}"),
            )
        })?;
        if commit_res.code != 0 {
            let (detail, _) = sanitize_output(commit_res.stderr_lossy().trim(), 400);
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!(
                    "生成合入提交失败{}",
                    if detail.is_empty() {
                        String::new()
                    } else {
                        format!("：{detail}")
                    }
                ),
            ));
        }
        let merge_commit_oid = commit_res.stdout_lossy().trim().to_string();
        if !is_full_oid(&merge_commit_oid) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "生成合入提交返回的 Commit OID 无效",
            ));
        }
        update_branch_ref_cas(
            merge_commit_oid.clone(),
            format!("mangosteen: merge {task_label} -> {safe_target}"),
        )
        .await?;
        return Ok(UncheckedOutBranchMergeResult {
            landed_hash: merge_commit_oid,
            mode: UncheckedOutBranchMergeMode::MergeTree,
            created_local_branch: creating_local_branch,
        });
    }

    if mt_res.code == 1 {
        let conflict_files = parse_merge_tree_conflict_files(&mt_res.stdout);
        let file_hint = if !conflict_files.is_empty() {
            let preview = conflict_files
                .iter()
                .take(6)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ");
            let extra = if conflict_files.len() > 6 {
                format!(" 等共 {} 个", conflict_files.len())
            } else {
                String::new()
            };
            format!("（冲突文件：{preview}{extra}）")
        } else {
            String::new()
        };
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            format!(
                "合入 {safe_target} 存在冲突{file_hint}，未改写当前任务分支。建议先同步 {safe_target} 并在对话中让 Agent 解决冲突。"
            ),
        ));
    }

    let (detail, _) = sanitize_output(mt_res.stderr_lossy().trim(), 400);
    Err(MangosteenError::new(
        MangosteenErrorCode::ExecutionFailed,
        format!(
            "当前 Git 版本不支持对象层合入 {safe_target}（需要 Git >= 2.38）{}",
            if detail.is_empty() {
                String::new()
            } else {
                format!("：{detail}")
            }
        ),
    ))
}
