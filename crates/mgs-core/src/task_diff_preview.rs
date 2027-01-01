//! Task diff observation, historical revision source resolution, safe repository file preview,
//! remote provider detection, and worktree/commit image serving.
//!
//! Mirrors `src/core/task_diff_preview.ts`.

use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use mgs_git::{
    ObserveCommitChangesOptions, ObserveGitChangesOptions, ReadGitCommitFileResult,
    create_empty_git_observation, exec_git, get_git_remote_url, list_git_worktrees,
    observe_commit_changes, observe_git_changes, observe_git_dirty_status, read_git_commit_file,
    resolve_git_toplevel, rev_parse_commit,
};
use mgs_protocol::{
    CommitInfo, DiffEvidenceStatus, GitObservation, GitRemoteProvider, MAX_ATTACHMENT_BYTES,
    MangosteenError, MangosteenErrorCode, MangosteenResult, ProjectMetadata, TaskBranchMode,
    TaskDeliveryState, TaskDiffStats, TaskState, TaskStatus,
};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command as TokioCommand;

pub use crate::attachments::{
    ServedAttachment, build_served_image_response, format_attachment_size, serve_worktree_image,
    validate_exact_relative_image_path,
};
use crate::fs::{canonical_root, canonicalize_clean};
use crate::general_workspace::{is_general_workspace, is_general_workspace_meta};
use crate::github::parse_github_repo_from_remote_url;
use crate::task_engine::list_code_root_files;
use crate::task_store::{read_project_meta, read_task_state};
use crate::task_worktree::{
    InspectTaskWorktreeOptions, ResolveTaskCodeRootOptions, TaskWorktreeInspection,
    inspect_task_worktree, is_task_owned_ephemeral_branch, list_task_wip_checkpoints,
    resolve_task_branch_mode, resolve_task_code_root,
};

const MAX_REPO_FILE_PREVIEW_BYTES: usize = 512 * 1024;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetBranchCheckedOutIn {
    Main,
    OtherWorktree,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedRemoteProvider {
    pub provider: Option<GitRemoteProvider>,
    pub repo: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDiffResponse {
    pub task_id: String,
    pub code_root: String,
    pub is_worktree: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_mode: Option<TaskBranchMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_owned: Option<bool>,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub base_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_base_branch_head: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behind_commits: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_dirty_files_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_branch_checked_out_in: Option<TargetBranchCheckedOutIn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_worktree_dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_worktree_dirty_files_count: Option<u64>,
    pub observation: GitObservation,
    pub diff_stats: TaskDiffStats,
    pub wip_checkpoints: Vec<CommitInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_origin_remote: Option<bool>,
    pub remote_provider: Option<GitRemoteProvider>,
    pub remote_repo: Option<String>,
    pub suggested_commit_message: String,
    pub suggested_pr_title: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveRevisionOrigin {
    Worktree,
    Main,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RepoFilePreviewSource {
    Worktree,
    Commit,
    Main,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TaskRevisionSource {
    Live {
        code_root: String,
        source: LiveRevisionOrigin,
        has_active_worktree: bool,
        inspection: TaskWorktreeInspection,
        state: Box<TaskState>,
    },
    Commit {
        commit_hash: String,
        has_active_worktree: bool,
        inspection: TaskWorktreeInspection,
        state: Box<TaskState>,
    },
    BranchSnapshot {
        commit_hash: String,
        branch: String,
        has_active_worktree: bool,
        inspection: TaskWorktreeInspection,
        state: Box<TaskState>,
    },
    SnapshotUnavailable {
        reason: String,
        has_active_worktree: bool,
        inspection: TaskWorktreeInspection,
        state: Box<TaskState>,
    },
    NoDeliveryClosed {
        has_active_worktree: bool,
        inspection: TaskWorktreeInspection,
        state: Box<TaskState>,
    },
}

impl TaskRevisionSource {
    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::Live { .. } => "live",
            Self::Commit { .. } => "commit",
            Self::BranchSnapshot { .. } => "branch_snapshot",
            Self::SnapshotUnavailable { .. } => "snapshot_unavailable",
            Self::NoDeliveryClosed { .. } => "no_delivery_closed",
        }
    }

    pub fn has_active_worktree(&self) -> bool {
        match self {
            Self::Live {
                has_active_worktree,
                ..
            }
            | Self::Commit {
                has_active_worktree,
                ..
            }
            | Self::BranchSnapshot {
                has_active_worktree,
                ..
            }
            | Self::SnapshotUnavailable {
                has_active_worktree,
                ..
            }
            | Self::NoDeliveryClosed {
                has_active_worktree,
                ..
            } => *has_active_worktree,
        }
    }

    pub fn inspection(&self) -> &TaskWorktreeInspection {
        match self {
            Self::Live { inspection, .. }
            | Self::Commit { inspection, .. }
            | Self::BranchSnapshot { inspection, .. }
            | Self::SnapshotUnavailable { inspection, .. }
            | Self::NoDeliveryClosed { inspection, .. } => inspection,
        }
    }

    pub fn state(&self) -> &TaskState {
        match self {
            Self::Live { state, .. }
            | Self::Commit { state, .. }
            | Self::BranchSnapshot { state, .. }
            | Self::SnapshotUnavailable { state, .. }
            | Self::NoDeliveryClosed { state, .. } => state,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ResolveTaskRevisionSourceOptions {
    pub sync_index: bool,
}

#[derive(Debug, Clone)]
pub struct GetTaskDiffOptions {
    pub sync_index: bool,
    /// Optional diff scope: `"baseline"` (default), `"working_tree"`, or `"commit"`.
    pub scope: Option<String>,
    /// Commit SHA used when `scope == Some("commit")`.
    pub commit: Option<String>,
}

impl Default for GetTaskDiffOptions {
    fn default() -> Self {
        Self {
            sync_index: true,
            scope: None,
            commit: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ServeTaskDiffImageOptions {
    pub download: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRepoFilePreview {
    pub path: String,
    pub content: String,
    pub line_count: usize,
    pub size_bytes: u64,
    pub binary: bool,
    pub truncated: bool,
    pub source: RepoFilePreviewSource,
}

// ---------------------------------------------------------------------------
// Remote provider & delivered commit resolution
// ---------------------------------------------------------------------------

pub async fn detect_remote_provider(
    project_root: &Path,
    project_meta: &ProjectMetadata,
) -> DetectedRemoteProvider {
    if let Some(repo) = project_meta
        .github
        .as_ref()
        .and_then(|g| g.repo.as_deref())
        .filter(|s| !s.is_empty())
    {
        return DetectedRemoteProvider {
            provider: Some(GitRemoteProvider::Github),
            repo: Some(repo.to_string()),
        };
    }
    let remote_url = get_git_remote_url(project_root, "origin")
        .await
        .ok()
        .flatten();
    let Some(url) = remote_url else {
        return DetectedRemoteProvider {
            provider: None,
            repo: None,
        };
    };
    if let Some(gh) = parse_github_repo_from_remote_url(Some(&url)) {
        return DetectedRemoteProvider {
            provider: Some(GitRemoteProvider::Github),
            repo: Some(gh),
        };
    }
    DetectedRemoteProvider {
        provider: None,
        repo: None,
    }
}

pub fn resolve_delivered_commit_candidates(delivery: Option<&TaskDeliveryState>) -> Vec<String> {
    let Some(delivery) = delivery else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    if let Some(pr) = delivery.pr.as_ref()
        && pr.state == mgs_protocol::PrState::Merged
        && let Some(merge_commit) = pr.merge_commit.as_deref().map(str::trim)
        && !merge_commit.is_empty()
    {
        candidates.push(merge_commit.to_string());
    }
    if let Some(hash) = delivery.commit_hash.as_deref().map(str::trim)
        && !hash.is_empty()
        && !candidates.iter().any(|c| c == hash)
    {
        candidates.push(hash.to_string());
    }
    candidates
}

/// Single authoritative revision source resolver shared by `get_task_diff`, `serve_task_diff_image`,
/// and `read_task_repo_file_preview` so text, image, and diff views always agree on live vs historical snapshot.
pub async fn resolve_task_revision_source(
    project_root: &Path,
    task_id: &str,
    opts: ResolveTaskRevisionSourceOptions,
) -> MangosteenResult<TaskRevisionSource> {
    let base = canonical_root(project_root)?;
    let state = read_task_state(&base, task_id)?;
    let inspection = inspect_task_worktree(
        &base,
        task_id,
        InspectTaskWorktreeOptions {
            sync_index: opts.sync_index,
            fresh: false,
        },
    )
    .await?;
    let has_active_worktree = inspection.exists;

    // Prefer historical delivered commit only when a live worktree is absent (including open PRs with
    // released worktrees) or when a closed+delivered task has NO unsaved work in its worktree.
    let uses_live_working_tree = !(state.status == TaskStatus::Closed
        && state.delivery.is_some()
        && !inspection.has_unsaved_work)
        && (has_active_worktree || (!state.worktree.enabled && state.status != TaskStatus::Closed));

    if uses_live_working_tree {
        let code_root = inspection.code_root.clone();
        return Ok(TaskRevisionSource::Live {
            code_root,
            source: if has_active_worktree {
                LiveRevisionOrigin::Worktree
            } else {
                LiveRevisionOrigin::Main
            },
            has_active_worktree,
            inspection,
            state: Box::new(state),
        });
    }

    for candidate in resolve_delivered_commit_candidates(state.delivery.as_ref()) {
        if let Some(resolved_hash) = rev_parse_commit(&base, &candidate).await {
            return Ok(TaskRevisionSource::Commit {
                commit_hash: resolved_hash,
                has_active_worktree,
                inspection,
                state: Box::new(state),
            });
        }
    }

    if state.delivery.is_some() {
        return Ok(TaskRevisionSource::SnapshotUnavailable {
            reason: "该任务缺少可还原的交付提交记录".to_string(),
            has_active_worktree,
            inspection,
            state: Box::new(state),
        });
    }

    // Undelivered worktree task whose local worktree was recycled/released: resolve its own
    // branch tip commit rather than falling back to whatever branch the main repo currently has checked out.
    if state.worktree.enabled
        && let Some(branch_name) = state.worktree.branch.as_deref().map(str::trim)
        && !branch_name.is_empty()
    {
        let branch_ref = format!("refs/heads/{branch_name}");
        if let Some(branch_hash) = rev_parse_commit(&base, &branch_ref).await {
            return Ok(TaskRevisionSource::BranchSnapshot {
                commit_hash: branch_hash,
                branch: branch_name.to_string(),
                has_active_worktree,
                inspection,
                state: Box::new(state),
            });
        }
    }

    Ok(TaskRevisionSource::NoDeliveryClosed {
        has_active_worktree,
        inspection,
        state: Box::new(state),
    })
}

// ---------------------------------------------------------------------------
// Safe repo file preview helpers
// ---------------------------------------------------------------------------

fn normalize_safe_repo_rel_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().replace('\\', "/");
    let cleaned = trimmed.strip_prefix("./").unwrap_or(&trimmed);
    if cleaned.is_empty() || cleaned.contains('\0') {
        return None;
    }
    if cleaned.starts_with('/') {
        return None;
    }
    // Reject Windows drive letter prefixes like `C:/...`.
    let bytes = cleaned.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        return None;
    }
    let parts: Vec<&str> = cleaned.split('/').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }
    for part in &parts {
        if *part == ".." || *part == "." || *part == ".git" {
            return None;
        }
    }
    Some(parts.join("/"))
}

fn is_binary_preview_buffer(buf: &[u8]) -> bool {
    let sample_len = buf.len().min(8192);
    buf[..sample_len].contains(&0)
}

struct SafeFileBytes {
    bytes: Vec<u8>,
    size_bytes: u64,
    truncated: bool,
}

fn path_relative_to_root(root: &Path, candidate: &Path) -> Option<String> {
    let rel = candidate.strip_prefix(root).ok()?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    if rel_str.is_empty() || rel_str.starts_with("..") || Path::new(&rel_str).is_absolute() {
        return None;
    }
    normalize_safe_repo_rel_path(&rel_str)
}

#[cfg(unix)]
fn verify_opened_fd_inside_repo(
    file: &fs::File,
    stat: &fs::Metadata,
    real_root: &Path,
    target: &Path,
    expected_real_target: &Path,
) -> bool {
    use std::os::unix::fs::MetadataExt;

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        let fd_link = format!("/proc/self/fd/{}", file.as_raw_fd());
        let Ok(fd_path) = fs::read_link(&fd_link) else {
            return false;
        };
        let fd_str = fd_path.to_string_lossy();
        if fd_str.is_empty() || fd_str.ends_with(" (deleted)") {
            return false;
        }
        if path_relative_to_root(real_root, &fd_path).is_none() {
            return false;
        }
        let Ok(post_stat) = fs::symlink_metadata(&fd_path) else {
            return false;
        };
        let _ = (target, expected_real_target);
        post_stat.dev() == stat.dev() && post_stat.ino() == stat.ino()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = file;
        let Ok(post_real) = canonicalize_clean(target) else {
            return false;
        };
        if post_real != expected_real_target {
            return false;
        }
        if path_relative_to_root(real_root, &post_real).is_none() {
            return false;
        }
        let Ok(post_stat) = fs::symlink_metadata(&post_real) else {
            return false;
        };
        post_stat.dev() == stat.dev() && post_stat.ino() == stat.ino()
    }
}

#[cfg(not(unix))]
fn verify_opened_fd_inside_repo(
    _file: &fs::File,
    _stat: &fs::Metadata,
    real_root: &Path,
    target: &Path,
    expected_real_target: &Path,
) -> bool {
    let Ok(post_real) = canonicalize_clean(target) else {
        return false;
    };
    if post_real != expected_real_target {
        return false;
    }
    path_relative_to_root(real_root, &post_real).is_some()
}

fn read_local_repo_file_safe(root_dir: &Path, rel_path: &str) -> Option<SafeFileBytes> {
    let real_root = canonicalize_clean(root_dir).ok()?;
    let target = real_root.join(rel_path);
    let real_target = canonicalize_clean(&target).ok()?;
    path_relative_to_root(&real_root, &real_target)?;

    let pre_stat = fs::symlink_metadata(&real_target).ok()?;
    if !pre_stat.file_type().is_file() {
        return None;
    }

    let mut open_opts = OpenOptions::new();
    open_opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let mut file = open_opts.open(&real_target).ok()?;
    let stat = file.metadata().ok()?;
    if !stat.is_file() {
        return None;
    }
    if !verify_opened_fd_inside_repo(&file, &stat, &real_root, &target, &real_target) {
        return None;
    }

    let size_bytes = stat.len();
    let read_len = (size_bytes as usize).min(MAX_REPO_FILE_PREVIEW_BYTES);
    let mut buf = vec![0u8; read_len];
    let mut total_read = 0usize;
    while total_read < read_len {
        match file.read(&mut buf[total_read..read_len]) {
            Ok(0) => break,
            Ok(n) => total_read += n,
            Err(_) => return None,
        }
    }
    buf.truncate(total_read);
    let truncated = size_bytes > MAX_REPO_FILE_PREVIEW_BYTES as u64
        && total_read == MAX_REPO_FILE_PREVIEW_BYTES;
    Some(SafeFileBytes {
        bytes: buf,
        size_bytes: if truncated {
            size_bytes
        } else {
            total_read as u64
        },
        truncated,
    })
}

async fn list_commit_repo_files_matching(
    repo_root: &Path,
    commit_hash: &str,
    rel_path: &str,
) -> Vec<String> {
    let Ok(res) = exec_git(
        repo_root,
        &["ls-tree", "-r", "-z", "--name-only", commit_hash],
        8_000,
        None,
        None,
    )
    .await
    else {
        return Vec::new();
    };
    if res.code != 0 {
        return Vec::new();
    }
    let suffix = format!("/{rel_path}");
    let mut matches = Vec::new();
    for raw in res.stdout_lossy().split('\0') {
        if raw.is_empty() {
            continue;
        }
        if raw == rel_path || raw.ends_with(&suffix) {
            matches.push(raw.to_string());
            if matches.len() >= 60 {
                break;
            }
        }
    }
    matches
}

/// Streams at most `MAX_REPO_FILE_PREVIEW_BYTES` (512 KiB) from a committed Git blob of ANY size
/// without buffering multi-megabyte objects in memory, keeping delivered previews consistent with live worktrees.
async fn read_commit_repo_file_safe(
    repo_root: &Path,
    commit_hash: &str,
    rel_path: &str,
) -> Option<SafeFileBytes> {
    let spec = format!("{commit_hash}:{rel_path}");
    let type_res = exec_git(repo_root, &["cat-file", "-t", &spec], 5_000, None, None)
        .await
        .ok()?;
    if type_res.code != 0 || type_res.stdout_lossy().trim() != "blob" {
        return None;
    }
    let size_res = exec_git(repo_root, &["cat-file", "-s", &spec], 5_000, None, None)
        .await
        .ok()?;
    if size_res.code != 0 {
        return None;
    }
    let size_bytes = size_res.stdout_lossy().trim().parse::<u64>().ok()?;
    if size_bytes == 0 {
        return Some(SafeFileBytes {
            bytes: Vec::new(),
            size_bytes: 0,
            truncated: false,
        });
    }

    let expect_truncate = size_bytes > MAX_REPO_FILE_PREVIEW_BYTES as u64;
    let target_bytes = (size_bytes as usize).min(MAX_REPO_FILE_PREVIEW_BYTES);

    let mut cmd = TokioCommand::new("git");
    cmd.arg("-C")
        .arg(repo_root)
        .args(["cat-file", "blob", &spec])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;

    let read_fut = async {
        let mut out = Vec::with_capacity(target_bytes);
        let mut chunk = [0u8; 8192];
        while out.len() < target_bytes {
            let remaining = target_bytes - out.len();
            let to_read = remaining.min(chunk.len());
            match stdout.read(&mut chunk[..to_read]).await {
                Ok(0) => break,
                Ok(n) => out.extend_from_slice(&chunk[..n]),
                Err(_) => return None,
            }
        }
        if expect_truncate && out.len() >= target_bytes {
            drop(stdout);
            let _ = child.kill().await;
            let _ = child.wait().await;
        } else {
            drop(stdout);
            let status = child.wait().await.ok()?;
            if !status.success() {
                return None;
            }
        }
        let collected = out.len();
        let truncated = expect_truncate && collected == MAX_REPO_FILE_PREVIEW_BYTES;
        Some(SafeFileBytes {
            bytes: out,
            size_bytes: if truncated {
                size_bytes
            } else {
                collected as u64
            },
            truncated,
        })
    };

    tokio::time::timeout(Duration::from_millis(8_000), read_fut)
        .await
        .ok()
        .flatten()
}

/// Safe read-only repository source file preview sharing the exact revision source selection
/// of `get_task_diff` and `serve_task_diff_image` (refusing main-repo fallback when a delivered snapshot is missing).
pub async fn read_task_repo_file_preview(
    project_root: &Path,
    task_id: &str,
    raw_rel_path: &str,
) -> MangosteenResult<TaskRepoFilePreview> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话不支持仓库源码预览",
        ));
    }
    let Some(rel_path) = normalize_safe_repo_rel_path(raw_rel_path) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的仓库文件路径",
        ));
    };

    let rev_source = resolve_task_revision_source(
        &base,
        task_id,
        ResolveTaskRevisionSourceOptions { sync_index: false },
    )
    .await?;

    if matches!(rev_source, TaskRevisionSource::SnapshotUnavailable { .. }) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "该任务的交付提交快照在本地不可用，无法预览历史源码",
        ));
    }
    if matches!(rev_source, TaskRevisionSource::NoDeliveryClosed { .. })
        && rev_source.state().worktree.enabled
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "该任务的 Worktree 与分支快照均不可用，无法预览对应分支源码",
        ));
    }

    let snapshot_commit_hash: Option<&str> = match &rev_source {
        TaskRevisionSource::Commit { commit_hash, .. }
        | TaskRevisionSource::BranchSnapshot { commit_hash, .. } => Some(commit_hash.as_str()),
        _ => None,
    };

    struct ResolvedPreviewBytes {
        path: String,
        source: RepoFilePreviewSource,
        file: SafeFileBytes,
    }

    let try_read_exact = |candidate_rel: String| {
        let base = base.clone();
        let rev_source = &rev_source;
        async move {
            match rev_source {
                TaskRevisionSource::Live {
                    code_root, source, ..
                } => read_local_repo_file_safe(Path::new(code_root), &candidate_rel).map(|file| {
                    ResolvedPreviewBytes {
                        path: candidate_rel,
                        source: match source {
                            LiveRevisionOrigin::Worktree => RepoFilePreviewSource::Worktree,
                            LiveRevisionOrigin::Main => RepoFilePreviewSource::Main,
                        },
                        file,
                    }
                }),
                TaskRevisionSource::Commit { commit_hash, .. }
                | TaskRevisionSource::BranchSnapshot { commit_hash, .. } => {
                    read_commit_repo_file_safe(&base, commit_hash, &candidate_rel)
                        .await
                        .map(|file| ResolvedPreviewBytes {
                            path: candidate_rel,
                            source: RepoFilePreviewSource::Commit,
                            file,
                        })
                }
                _ => read_local_repo_file_safe(&base, &candidate_rel).map(|file| {
                    ResolvedPreviewBytes {
                        path: candidate_rel,
                        source: RepoFilePreviewSource::Main,
                        file,
                    }
                }),
            }
        }
    };

    let mut found = try_read_exact(rel_path.clone()).await;
    if found.is_none() {
        // Fallback for basename / suffix links (e.g. `RightPanel.tsx` or `mangosteen/RightPanel.tsx`)
        let candidates: Vec<String> = if let Some(commit_hash) = snapshot_commit_hash {
            list_commit_repo_files_matching(&base, commit_hash, &rel_path).await
        } else {
            let search_root = match &rev_source {
                TaskRevisionSource::Live { code_root, .. } => Path::new(code_root),
                _ => base.as_path(),
            };
            let base_name = rel_path.rsplit('/').next().unwrap_or(&rel_path);
            let suffix = format!("/{rel_path}");
            list_code_root_files(search_root, base_name, 60)?
                .into_iter()
                .filter(|f| f == &rel_path || f.ends_with(&suffix))
                .collect()
        };

        if candidates.len() == 1 {
            if let Some(resolved_rel) = normalize_safe_repo_rel_path(&candidates[0]) {
                found = try_read_exact(resolved_rel).await;
            }
        } else if candidates.len() > 1 {
            let sample = candidates
                .iter()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .join("、");
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                format!("找到多个同名文件（{sample}），请提供更完整路径"),
            ));
        }
    }

    let Some(found) = found else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("仓库中未找到文件：{rel_path}"),
        ));
    };

    let binary = is_binary_preview_buffer(&found.file.bytes);
    let content = if binary {
        String::new()
    } else {
        String::from_utf8_lossy(&found.file.bytes).into_owned()
    };
    let line_count = if binary || content.is_empty() {
        0
    } else {
        content.replace("\r\n", "\n").split('\n').count()
    };

    Ok(TaskRepoFilePreview {
        path: found.path,
        content,
        line_count,
        size_bytes: found.file.size_bytes,
        binary,
        truncated: found.file.truncated,
        source: found.source,
    })
}

// ---------------------------------------------------------------------------
// get_task_diff
// ---------------------------------------------------------------------------

pub async fn get_task_diff(
    project_root: &Path,
    task_id: &str,
    opts: GetTaskDiffOptions,
) -> MangosteenResult<TaskDiffResponse> {
    let base = canonical_root(project_root)?;
    let project_meta = read_project_meta(&base)?;
    let state = read_task_state(&base, task_id)?;

    if is_general_workspace_meta(Some(&project_meta)) {
        let suggested_commit_message = {
            let trimmed = state.title.trim();
            if trimmed.is_empty() {
                format!("Update from {}", state.id)
            } else {
                trimmed.to_string()
            }
        };
        let code_root = resolve_task_code_root(
            &base,
            &state.worktree,
            Some(task_id),
            ResolveTaskCodeRootOptions::default(),
        )?
        .to_string_lossy()
        .into_owned();
        let mut obs = create_empty_git_observation();
        obs.is_git_repo = false;
        obs.diff_status = DiffEvidenceStatus::Unavailable;
        obs.diff_reason = Some("通用会话未绑定代码仓库，无 Diff 信息".to_string());
        return Ok(TaskDiffResponse {
            task_id: task_id.to_string(),
            code_root,
            is_worktree: false,
            branch_mode: Some(TaskBranchMode::MainDir),
            branch_owned: Some(false),
            branch: None,
            base_branch: None,
            base_head: None,
            current_base_branch_head: None,
            behind_commits: None,
            main_dirty: Some(false),
            main_dirty_files_count: Some(0),
            target_branch_checked_out_in: Some(TargetBranchCheckedOutIn::None),
            target_worktree_dirty: Some(false),
            target_worktree_dirty_files_count: Some(0),
            observation: obs,
            diff_stats: TaskDiffStats::default(),
            wip_checkpoints: Vec::new(),
            has_origin_remote: Some(false),
            remote_provider: None,
            remote_repo: None,
            suggested_commit_message: suggested_commit_message.clone(),
            suggested_pr_title: suggested_commit_message,
        });
    }

    let rev_source = resolve_task_revision_source(
        &base,
        task_id,
        ResolveTaskRevisionSourceOptions {
            sync_index: opts.sync_index,
        },
    )
    .await?;
    let has_active_worktree = rev_source.has_active_worktree();
    let uses_live_working_tree = matches!(rev_source, TaskRevisionSource::Live { .. });
    let inspection = rev_source.inspection().clone();

    let scope_norm = opts
        .scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let commit_req = opts
        .commit
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut base_branch = state.worktree.base_branch.clone();
    let (observation, diff_stats, base_head) = match &rev_source {
        TaskRevisionSource::Live { code_root, .. } => {
            if scope_norm == Some("commit")
                && let Some(commit_hash) = commit_req
            {
                let mut resolved = observe_commit_changes(
                    code_root,
                    commit_hash,
                    ObserveCommitChangesOptions {
                        include_diff: true,
                        include_commits: false,
                        ..Default::default()
                    },
                )
                .await?;
                if let Ok(meta_obs) = observe_git_changes(
                    code_root,
                    ObserveGitChangesOptions {
                        since_head: inspection.base_head.clone(),
                        include_diff: false,
                        include_commits: true,
                        ..Default::default()
                    },
                )
                .await
                {
                    resolved.observation.commits = meta_obs.commits;
                }
                let bh = resolved
                    .observation
                    .baseline_head
                    .clone()
                    .or_else(|| inspection.base_head.clone());
                (resolved.observation, resolved.diff_stats, bh)
            } else if scope_norm == Some("working_tree") {
                let mut obs = observe_git_changes(
                    code_root,
                    ObserveGitChangesOptions {
                        since_head: None,
                        include_diff: true,
                        include_commits: false,
                        ..Default::default()
                    },
                )
                .await?;
                if let Ok(meta_obs) = observe_git_changes(
                    code_root,
                    ObserveGitChangesOptions {
                        since_head: inspection.base_head.clone(),
                        include_diff: false,
                        include_commits: true,
                        ..Default::default()
                    },
                )
                .await
                {
                    obs.commits = meta_obs.commits;
                }
                let stats = TaskDiffStats {
                    files_changed: obs.files.len() as u64,
                    additions: obs.files.iter().filter_map(|f| f.additions).sum(),
                    deletions: obs.files.iter().filter_map(|f| f.deletions).sum(),
                };
                (obs, stats, inspection.base_head.clone())
            } else {
                let obs = observe_git_changes(
                    code_root,
                    ObserveGitChangesOptions {
                        since_head: inspection.base_head.clone(),
                        include_diff: true,
                        include_commits: true,
                        ..Default::default()
                    },
                )
                .await?;
                (obs, inspection.diff_stats, inspection.base_head.clone())
            }
        }
        other => {
            base_branch = state
                .delivery
                .as_ref()
                .and_then(|d| d.target_branch.clone())
                .or_else(|| {
                    state
                        .delivery
                        .as_ref()
                        .and_then(|d| d.pr.as_ref())
                        .map(|p| p.base_branch.clone())
                })
                .or_else(|| state.worktree.base_branch.clone());
            match other {
                TaskRevisionSource::Commit { commit_hash, .. } => {
                    let target_hash = if scope_norm == Some("commit") {
                        commit_req.unwrap_or(commit_hash.as_str())
                    } else {
                        commit_hash.as_str()
                    };
                    let resolved = observe_commit_changes(
                        &base,
                        target_hash,
                        ObserveCommitChangesOptions {
                            include_diff: true,
                            include_commits: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                    let bh = resolved.observation.baseline_head.clone();
                    (resolved.observation, resolved.diff_stats, bh)
                }
                TaskRevisionSource::SnapshotUnavailable { reason, .. } => {
                    let mut obs = create_empty_git_observation();
                    obs.is_git_repo = inspection.is_git_repo;
                    obs.diff_status = DiffEvidenceStatus::Unavailable;
                    obs.diff_reason = Some(reason.clone());
                    obs.baseline_available = false;
                    (obs, TaskDiffStats::default(), None)
                }
                _ => {
                    let mut obs = create_empty_git_observation();
                    obs.is_git_repo = inspection.is_git_repo;
                    obs.diff_status = if inspection.is_git_repo {
                        DiffEvidenceStatus::Empty
                    } else {
                        DiffEvidenceStatus::Unavailable
                    };
                    obs.diff_reason = if inspection.is_git_repo {
                        None
                    } else {
                        Some("代码根目录不是 Git 仓库，无法采集 Diff".to_string())
                    };
                    (obs, TaskDiffStats::default(), None)
                }
            }
        }
    };

    let wip_checkpoints = list_task_wip_checkpoints(&base, task_id)?;
    let branch_mode = resolve_task_branch_mode(&state.worktree);
    let branch_owned = is_task_owned_ephemeral_branch(&state.worktree);

    let (remote, origin_remote_url, main_dirty_status, git_worktrees) = tokio::join!(
        detect_remote_provider(&base, &project_meta),
        async { get_git_remote_url(&base, "origin").await.ok().flatten() },
        async {
            if has_active_worktree && uses_live_working_tree {
                observe_git_dirty_status(&base).await.ok().flatten()
            } else {
                None
            }
        },
        async {
            if has_active_worktree && uses_live_working_tree {
                list_git_worktrees(&base, false).await.unwrap_or_default()
            } else {
                Vec::new()
            }
        }
    );

    let mut target_branch_checked_out_in = TargetBranchCheckedOutIn::None;
    let mut target_worktree_dirty = false;
    let mut target_worktree_dirty_files_count = 0u64;
    if has_active_worktree
        && uses_live_working_tree
        && let Some(ref tb) = base_branch
    {
        let target_wt = git_worktrees
            .iter()
            .find(|w| !(w.prunable && w.missing) && w.branch.as_deref() == Some(tb.as_str()));
        match target_wt {
            None => {
                target_branch_checked_out_in = TargetBranchCheckedOutIn::None;
            }
            Some(wt) if wt.is_main => {
                target_branch_checked_out_in = TargetBranchCheckedOutIn::Main;
                target_worktree_dirty = main_dirty_status.as_ref().is_some_and(|s| s.dirty);
                target_worktree_dirty_files_count = main_dirty_status
                    .as_ref()
                    .map(|s| s.files_count)
                    .unwrap_or(0);
            }
            Some(wt) if wt.path != inspection.code_root => {
                target_branch_checked_out_in = TargetBranchCheckedOutIn::OtherWorktree;
                let other_dirty = observe_git_dirty_status(&wt.path).await.ok().flatten();
                target_worktree_dirty = other_dirty.as_ref().is_some_and(|s| s.dirty);
                target_worktree_dirty_files_count =
                    other_dirty.as_ref().map(|s| s.files_count).unwrap_or(0);
            }
            Some(_) => {}
        }
    }

    let suggested_commit_message = {
        let trimmed = state.title.trim();
        if trimmed.is_empty() {
            format!("Update from {}", state.id)
        } else {
            trimmed.to_string()
        }
    };

    Ok(TaskDiffResponse {
        task_id: task_id.to_string(),
        code_root: inspection.code_root,
        current_base_branch_head: Some(inspection.current_base_branch_head),
        is_worktree: has_active_worktree,
        branch_mode: Some(branch_mode),
        branch_owned: Some(branch_owned),
        branch: state.worktree.branch,
        base_branch,
        base_head,
        behind_commits: Some(inspection.behind_commits),
        main_dirty: Some(main_dirty_status.as_ref().is_some_and(|s| s.dirty)),
        main_dirty_files_count: Some(
            main_dirty_status
                .as_ref()
                .map(|s| s.files_count)
                .unwrap_or(0),
        ),
        target_branch_checked_out_in: Some(target_branch_checked_out_in),
        target_worktree_dirty: Some(target_worktree_dirty),
        target_worktree_dirty_files_count: Some(target_worktree_dirty_files_count),
        observation,
        diff_stats,
        wip_checkpoints,
        has_origin_remote: Some(origin_remote_url.is_some()),
        remote_provider: remote.provider,
        remote_repo: remote.repo,
        suggested_commit_message: suggested_commit_message.clone(),
        suggested_pr_title: suggested_commit_message,
    })
}

// ---------------------------------------------------------------------------
// serve_task_diff_image
// ---------------------------------------------------------------------------

/// Serves an image for a project task's Diff / relative preview using the exact same revision
/// source as `get_task_diff`:
/// - active worktree or live open task -> reads safely from the live working tree;
/// - cleaned-up worktree / closed task -> reads from the exact delivered Git commit resolved by `get_task_diff`.
pub async fn serve_task_diff_image(
    project_root: &Path,
    task_id: &str,
    rel_path: &str,
    opts: ServeTaskDiffImageOptions,
) -> MangosteenResult<ServedAttachment> {
    let base = canonical_root(project_root)?;
    let project_meta = read_project_meta(&base)?;
    if is_general_workspace_meta(Some(&project_meta)) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话请通过临时文件接口访问产物",
        ));
    }
    let validated = validate_exact_relative_image_path(rel_path)?;
    let rev_source = resolve_task_revision_source(
        &base,
        task_id,
        ResolveTaskRevisionSourceOptions { sync_index: false },
    )
    .await?;

    if let TaskRevisionSource::Live {
        code_root,
        inspection,
        ..
    } = rev_source
    {
        let mut live_rel = validated.rel_path.clone();
        if inspection.is_git_repo {
            let git_root = resolve_git_toplevel(&code_root).await;
            if let Ok(sub) = Path::new(&code_root).strip_prefix(&git_root) {
                let sub_rel = sub.to_string_lossy().replace('\\', "/");
                if !sub_rel.is_empty()
                    && sub_rel != "."
                    && !sub_rel.starts_with("..")
                    && let Some(stripped) = live_rel.strip_prefix(&format!("{sub_rel}/"))
                {
                    live_rel = stripped.to_string();
                }
            }
        }
        return serve_worktree_image(Path::new(&code_root), &live_rel, opts.download);
    }

    if let TaskRevisionSource::Commit { commit_hash, .. }
    | TaskRevisionSource::BranchSnapshot { commit_hash, .. } = rev_source
    {
        match read_git_commit_file(
            &base,
            &commit_hash,
            &validated.rel_path,
            MAX_ATTACHMENT_BYTES,
        )
        .await?
        {
            ReadGitCommitFileResult::Ok(bytes) => {
                return build_served_image_response(&validated, bytes, opts.download);
            }
            ReadGitCommitFileResult::Symlink => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::SymlinkNotAllowed,
                    "禁止读取符号链接图片",
                ));
            }
            ReadGitCommitFileResult::NotFile => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "目标路径不是普通文件",
                ));
            }
            ReadGitCommitFileResult::TooLarge { .. } => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::PayloadTooLarge,
                    format!(
                        "图片超过 {} 预览上限",
                        format_attachment_size(MAX_ATTACHMENT_BYTES as u64)
                    ),
                ));
            }
            ReadGitCommitFileResult::NotFound => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    format!("已交付提交中未找到图片: {}", validated.rel_path),
                ));
            }
            ReadGitCommitFileResult::CommitMissing => {}
        }
    }

    Err(MangosteenError::new(
        MangosteenErrorCode::NotFound,
        "该任务缺少可还原的交付提交记录",
    ))
}
