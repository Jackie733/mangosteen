//! Commit inspection, counting, subject sampling (`gix`-accelerated), and branch squashing.
//!
//! Mirrors `src/core/git/commits.ts`.

use std::collections::BTreeSet;
use std::path::Path;

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};

use crate::commands::{
    EXCLUDE_PATHSPECS, GIT_TIMEOUT_MS, exec_git, exec_git_default, is_excluded_git_path,
    parse_porcelain_z, resolve_git_commit_env_async, resolve_git_toplevel,
};
use crate::gix_fast;
use crate::snapshot::{SnapshotOptions, observe_git_snapshot};
use crate::util::{canonical_root, is_valid_git_ref_name};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadCommitInfo {
    pub commit_hash: String,
    pub short_hash: String,
    pub subject: String,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SquashBranchResult {
    pub commit_hash: String,
    pub short_hash: String,
    pub branch: Option<String>,
    pub files: Vec<String>,
    pub before_fingerprint: Option<String>,
    pub after_fingerprint: Option<String>,
    pub squashed_count: u64,
    pub orig_head: Option<String>,
}

/// Squashes all commits since `base_ref` plus any non-mangosteen working-tree edits on a sandbox
/// branch into a single clean commit with `commit_message`. Rolls back with `git reset --soft`
/// on failure.
pub async fn squash_branch_commits_to_single_commit(
    wt_dir: impl AsRef<Path>,
    base_ref: &str,
    commit_message: &str,
) -> MangosteenResult<SquashBranchResult> {
    let wt = canonical_root(wt_dir)?;
    let before_snap = observe_git_snapshot(&wt, SnapshotOptions::default()).await?;
    let orig_head = get_head_commit_info(&wt).await?.map(|h| h.commit_hash);
    let ahead_before = count_commits_between(&wt, base_ref, "HEAD").await?;
    let git_root = resolve_git_toplevel(&wt).await;

    let mut status_args = vec!["status", "--porcelain=v1", "-z", "-uall", "--", "."];
    status_args.extend_from_slice(&EXCLUDE_PATHSPECS);
    let dirty_entries = match exec_git_default(&wt, &status_args).await {
        Ok(r) if r.code == 0 => parse_porcelain_z(&r.stdout),
        _ => Vec::new(),
    };

    let mut dirty_set = BTreeSet::new();
    for entry in dirty_entries {
        for p in [Some(entry.path), entry.orig_path].into_iter().flatten() {
            if !p.is_empty() && p != "node_modules" && !p.starts_with("node_modules/") {
                dirty_set.insert(p);
            }
        }
    }
    let dirty_paths: Vec<String> = dirty_set.into_iter().collect();

    let reset_res = exec_git(&wt, &["reset", "--soft", base_ref], 30_000, None, None)
        .await
        .map_err(|e| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("压缩沙箱提交历史失败: {e}"),
            )
        })?;
    if reset_res.code != 0 {
        let stderr = reset_res.stderr_lossy();
        let stdout = reset_res.stdout_lossy();
        let msg = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!(
                "压缩沙箱提交历史失败: {}",
                if msg.is_empty() {
                    "git reset --soft 失败"
                } else {
                    msg
                }
            ),
        ));
    }

    let inner = async {
        for chunk in dirty_paths.chunks(100) {
            let mut add_args = vec!["--literal-pathspecs", "add", "-A", "--"];
            for p in chunk {
                add_args.push(p.as_str());
            }
            let add_res = exec_git(&git_root, &add_args, 30_000, None, None)
                .await
                .map_err(|e| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        format!("暂存压缩提交文件失败: {e}"),
                    )
                })?;
            if add_res.code != 0 {
                let stderr = add_res.stderr_lossy();
                let stdout = add_res.stdout_lossy();
                let msg = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else {
                    stdout.trim()
                };
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "暂存压缩提交文件失败: {}",
                        if msg.is_empty() {
                            "git add 失败"
                        } else {
                            msg
                        }
                    ),
                ));
            }
        }

        // Never include Mangosteen metadata or node_modules in squashed delivery commits.
        let _ = exec_git(
            &git_root,
            &[
                "reset",
                "-q",
                "HEAD",
                "--",
                ".mangosteen",
                ".omp/mangosteen",
                "node_modules",
            ],
            GIT_TIMEOUT_MS,
            None,
            None,
        )
        .await;

        let staged_res = exec_git_default(&wt, &["diff", "--cached", "--name-only", "-z"]).await;
        let staged_files: Vec<String> = match staged_res {
            Ok(r) if r.code == 0 => r
                .stdout_lossy()
                .split('\0')
                .filter(|p| !is_excluded_git_path(p, &[]))
                .map(str::to_string)
                .collect(),
            _ => Vec::new(),
        };
        if staged_files.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "沙箱相对基线没有可压缩交付的代码改动",
            ));
        }

        let commit_env = resolve_git_commit_env_async(&wt).await;
        let commit_res = exec_git(
            &wt,
            &["commit", "--no-verify", "-F", "-"],
            30_000,
            Some(commit_message),
            Some(&commit_env),
        )
        .await
        .map_err(|e| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建压缩交付提交失败: {e}"),
            )
        })?;
        if commit_res.code != 0 {
            let stderr = commit_res.stderr_lossy();
            let stdout = commit_res.stdout_lossy();
            let msg = if !stderr.trim().is_empty() {
                stderr.trim()
            } else {
                stdout.trim()
            };
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!(
                    "创建压缩交付提交失败: {}",
                    if msg.is_empty() {
                        "git commit 失败"
                    } else {
                        msg
                    }
                ),
            ));
        }

        let Some(head_info) = get_head_commit_info(&wt).await? else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "压缩提交已创建但无法读取提交哈希",
            ));
        };
        let after_snap = observe_git_snapshot(
            &wt,
            SnapshotOptions {
                bypass_coalesce: true,
            },
        )
        .await?;
        Ok(SquashBranchResult {
            commit_hash: head_info.commit_hash,
            short_hash: head_info.short_hash,
            branch: head_info.branch,
            files: staged_files,
            before_fingerprint: before_snap.map(|s| s.fingerprint),
            after_fingerprint: after_snap.map(|s| s.fingerprint),
            squashed_count: ahead_before,
            orig_head: orig_head.clone(),
        })
    }
    .await;

    if inner.is_err()
        && let Some(ref oh) = orig_head
    {
        let _ = exec_git(&wt, &["reset", "--soft", oh], 30_000, None, None).await;
    }
    inner
}

/// Reads current HEAD commit hash, short hash, subject, and branch name (`gix`-accelerated).
pub async fn get_head_commit_info(
    root: impl AsRef<Path>,
) -> MangosteenResult<Option<HeadCommitInfo>> {
    let base = canonical_root(root)?;
    if let Some(info_opt) = gix_fast::get_head_commit_info(&base) {
        return Ok(info_opt.map(|i| HeadCommitInfo {
            commit_hash: i.commit_hash,
            short_hash: i.short_hash,
            subject: i.subject,
            branch: i.branch,
        }));
    }

    let (log_res, branch_res) = tokio::join!(
        exec_git_default(&base, &["log", "-1", "--format=%H%x00%h%x00%s", "HEAD"]),
        exec_git_default(&base, &["rev-parse", "--abbrev-ref", "HEAD"]),
    );
    let Ok(log_res) = log_res else {
        return Ok(None);
    };
    if log_res.code != 0 {
        return Ok(None);
    }
    let raw = log_res.stdout_lossy();
    let trimmed_eol = raw
        .strip_suffix("\r\n")
        .or_else(|| raw.strip_suffix('\n'))
        .unwrap_or(&raw);
    let mut parts = trimmed_eol.split('\0');
    let commit_hash = parts.next().map(str::trim).unwrap_or_default().to_string();
    if commit_hash.is_empty() {
        return Ok(None);
    }
    let short_hash = parts
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| commit_hash[..commit_hash.len().min(7)].to_string());
    let subject = parts.next().map(str::trim).unwrap_or_default().to_string();
    let branch = match branch_res {
        Ok(r) if r.code == 0 => {
            let name = r.stdout_lossy().trim().to_string();
            if !name.is_empty() && name != "HEAD" {
                Some(name)
            } else {
                None
            }
        }
        _ => None,
    };
    Ok(Some(HeadCommitInfo {
        commit_hash,
        short_hash,
        subject,
        branch,
    }))
}

/// Recent commit subjects on `git_ref` as delivery-title style samples
/// (WIP checkpoints and merges filtered out; `gix`-accelerated).
pub async fn list_recent_commit_subjects(
    root: impl AsRef<Path>,
    git_ref: &str,
    limit: usize,
) -> MangosteenResult<Vec<String>> {
    let base = canonical_root(root)?;
    if !is_valid_git_ref_name(git_ref) {
        return Ok(Vec::new());
    }
    let capped = limit.clamp(1, 50);
    if let Some(subjects) = gix_fast::list_recent_commit_subjects(&base, git_ref, capped) {
        return Ok(subjects);
    }

    let n_arg = format!("-n{capped}");
    let Ok(res) = exec_git_default(&base, &["log", &n_arg, "--format=%s", git_ref]).await else {
        return Ok(Vec::new());
    };
    if res.code != 0 {
        return Ok(Vec::new());
    }
    let subjects = res
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|line| {
            if line.is_empty() {
                return false;
            }
            let lower = line.to_ascii_lowercase();
            !lower.starts_with("wip(") && !gix_fast::is_merge_subject(&lower)
        })
        .map(str::to_string)
        .collect();
    Ok(subjects)
}

/// Counts commits reachable from `head_ref` that are not in `base_ref` (`gix`-accelerated).
pub async fn count_commits_between(
    root: impl AsRef<Path>,
    base_ref: &str,
    head_ref: &str,
) -> MangosteenResult<u64> {
    let base = canonical_root(root)?;
    if !is_valid_git_ref_name(base_ref) || !is_valid_git_ref_name(head_ref) {
        return Ok(0);
    }
    if let Some(count) = gix_fast::count_commits_between(&base, base_ref, head_ref) {
        return Ok(count);
    }

    let range = format!("{base_ref}..{head_ref}");
    let Ok(res) = exec_git_default(&base, &["rev-list", "--count", &range]).await else {
        return Ok(0);
    };
    if res.code != 0 {
        return Ok(0);
    }
    Ok(res.stdout_lossy().trim().parse::<u64>().unwrap_or(0))
}
