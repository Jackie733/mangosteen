//! 4-level Git worktree lifecycle management, checkpoint capture/restoration,
//! file overlap detection, idle recycling, and baseline synchronization for Mangosteen tasks.
//!
//! Mirrors `src/core/task_worktree.ts`.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Command as StdCommand, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_git::{
    CaptureWorkingTreeOptions, CheckoutMainBranchInput, MergeTreeConflictOptions, SnapshotOptions,
    capture_working_tree_tree_oid, checkout_main_workspace_branch,
    compute_commit_content_tree_fingerprint, count_commits_between, exec_git, exec_git_default,
    inspect_merge_tree_conflict, is_ancestor_commit, is_branch_content_landed,
    is_excluded_git_path, list_git_worktrees, observe_git_snapshot,
    observe_git_snapshot_with_entries, read_current_git_branch, resolve_default_base_branch,
    resolve_git_commit_env, resolve_git_commit_env_async, rev_parse_commit,
};
use mgs_protocol::{
    AgentAction, BranchRefSource, CascadeSyncItemResult, CascadeSyncStatus, CommitInfo,
    MangosteenError, MangosteenErrorCode, MangosteenResult, ProjectMetadata,
    ProjectShellPreference, RunStatus, TaskBranchMode, TaskDiffStats, TaskRewindAffectedFile,
    TaskState, TaskStatus, TaskWorktreeSetupStatus, TaskWorktreeState,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command as TokioCommand;
use tokio::sync::{Semaphore, watch};

use crate::code_lock::{CodeRootLockMode, CodeRootLockOwner, with_code_root_lock};
use crate::fs::{
    AtomicWriteOptions, atomic_write_buffer, atomic_write_file, canonical_root, read_bounded_text,
    resolve_safe_path,
};
use crate::general_workspace::{
    ensure_general_task_scratch_dir_in_hub, general_task_scratch_dir_path_in_hub,
    is_general_workspace, is_general_workspace_meta, resolve_hub_base_dir,
    resolve_validated_task_scratch_dir_in_hub,
};
use crate::process_tree::{
    KillProcessTreeOptions, configure_tokio_process_group, kill_tokio_child_process_tree,
};
use crate::shell::{ShellResolveDeps, resolve_execution_shell};
use crate::task_engine::{
    EnvSanitizePurpose, SanitizeEnvOptions, TaskWorktreePatch, UpdateTaskMetaOptions,
    UpdateTaskMetaPatch, build_sanitized_child_env, update_task_meta,
};
use crate::task_store::{
    UpdateIndexDiffStatsOptions, read_project_meta_or_null, read_task_index, read_task_state,
    update_task_index_diff_stats,
};
use crate::validate::{
    assert_task_id, sanitize_output, validate_git_branch_name, validate_git_remote_name,
};

const MAX_COPY_FILES: usize = 64;
const MAX_COPY_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const WORKTREE_SETUP_TIMEOUT_MS: u64 = 5 * 60_000;
const MAX_OVERLAP_SCAN_CONCURRENCY: usize = 4;
const MAX_OVERLAP_FILES_CACHE: usize = 256;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskWorktreeInspection {
    pub exists: bool,
    pub is_git_repo: bool,
    pub code_root: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub base_head: Option<String>,
    /// Current tip commit hash of the base branch (e.g. local main), null if unavailable.
    pub current_base_branch_head: Option<String>,
    pub code_tree_hash: Option<String>,
    pub dirty: bool,
    pub ahead_commits: u64,
    /// Commits the base branch has advanced beyond this worktree's merge-base.
    pub behind_commits: u64,
    pub has_unsaved_work: bool,
    pub diff_stats: TaskDiffStats,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed_files: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeFileOverlap {
    pub task_id: String,
    pub task_title: String,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ResolveTaskCodeRootOptions {
    pub create_scratch: bool,
    pub hub_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, Default)]
pub struct CreateTaskWorktreeOptions {
    pub branch_mode: Option<TaskBranchMode>,
    pub branch: Option<String>,
    pub branch_source: Option<BranchRefSource>,
    pub base_branch: Option<String>,
    pub base_ref: Option<String>,
    pub remote: Option<String>,
    pub ignore_setup_failure: bool,
    pub skip_setup: bool,
    /// Optional setup script timeout override in milliseconds (defaults to `WORKTREE_SETUP_TIMEOUT_MS`).
    pub setup_timeout_ms: Option<u64>,
    /// Optional hub directory override (defaults to `resolve_hub_base_dir()`).
    pub hub_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, Default)]
pub struct SetupTaskWorktreeOptions {
    /// Optional explicit setup commands to execute sequentially in the worktree.
    /// When `None`, executes `projectMeta.worktree.setupScript` if configured.
    pub setup_commands: Option<Vec<String>>,
    /// Optional per-command timeout in milliseconds (defaults to `WORKTREE_SETUP_TIMEOUT_MS`).
    pub timeout_ms: Option<u64>,
    /// Optional shell preference override (defaults to `projectMeta.shell`).
    pub shell_preference: Option<ProjectShellPreference>,
}

#[derive(Debug, Clone, Default)]
pub struct EnsureTaskWorktreeMountedOptions {
    pub active_task_ids: Option<HashSet<String>>,
    pub skip_setup: bool,
    pub setup_timeout_ms: Option<u64>,
    pub hub_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsureTaskWorktreeMountedResult {
    pub code_root: PathBuf,
    pub worktree: TaskWorktreeState,
    pub remounted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedGitNumstat {
    pub diff_stats: TaskDiffStats,
    pub changed_files: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct InspectTaskWorktreeOptions {
    pub sync_index: bool,
    pub fresh: bool,
}

impl Default for InspectTaskWorktreeOptions {
    fn default() -> Self {
        Self {
            sync_index: true,
            fresh: false,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DetectWorktreeFileOverlapsOptions {
    pub concurrency: Option<usize>,
}

#[derive(Debug, Clone, Default)]
pub struct CommitTaskWipCheckpointOptions {
    pub parent_lease_id: Option<String>,
    pub throw_on_error: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitTaskWipCheckpointResult {
    pub committed: bool,
    pub commit_hash: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollbackTaskWipResult {
    pub head: String,
    pub diff_stats: TaskDiffStats,
}

#[derive(Debug, Clone, Default)]
pub struct CaptureTaskRunCheckpointOptions {
    pub parent_lease_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedRunCheckpoint {
    pub captured: bool,
    pub commit_oid: Option<String>,
    pub base_head: Option<String>,
    pub index_tree: Option<String>,
    pub ref_name: Option<String>,
    pub code_tree_hash: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CaptureTaskReviewSnapshotOptions {
    pub defer_pin: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedReviewSnapshot {
    pub commit_oid: Option<String>,
    pub base_head: Option<String>,
    pub ref_name: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CaptureTaskWorktreeCheckpointOptions {
    pub skip_lock: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedWorktreeCheckpoint {
    pub git_commit: Option<String>,
    pub base_head: Option<String>,
    pub worktree_base_head: Option<String>,
    pub index_tree: Option<String>,
    pub ref_name: Option<String>,
    pub code_tree_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeCommitDiffPreview {
    pub valid: bool,
    pub affected_files: Vec<TaskRewindAffectedFile>,
    pub diff_stats: TaskDiffStats,
}

#[derive(Debug, Clone, Default)]
pub struct CaptureWorktreeDurableBackupOptions {
    pub parent_lease_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeDurableBackup {
    pub head: String,
    pub snapshot_commit: String,
    pub index_tree: Option<String>,
    pub backup_ref_name: String,
    pub index_backup_ref_name: Option<String>,
    pub code_tree_hash: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct InspectWorktreeStateFingerprintOptions {
    pub parent_lease_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeStateFingerprint {
    pub head: Option<String>,
    pub code_tree_hash: Option<String>,
    pub index_tree_oid: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct RestoreTaskWorktreeToCheckpointOptions {
    pub git_commit: String,
    pub base_head: Option<String>,
    /// `None` preserves existing `state.worktree.base_head`; `Some(v)` overrides comparison base.
    pub worktree_base_head: Option<Option<String>>,
    pub index_tree: Option<String>,
    pub parent_lease_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoredWorktreeCheckpoint {
    pub head: String,
    pub diff_stats: TaskDiffStats,
    pub code_tree_hash: Option<String>,
    pub index_tree_oid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CleanupTaskWorktreeOptions {
    pub force: bool,
    /// Defaults to `true` (matching TS `opts.deleteBranch !== false`).
    pub delete_branch: bool,
    pub allow_delete_unowned_branch: bool,
    pub mark_recycled: bool,
    pub dry_run: bool,
    pub parent_lease_id: Option<String>,
}

impl Default for CleanupTaskWorktreeOptions {
    fn default() -> Self {
        Self {
            force: false,
            delete_branch: true,
            allow_delete_unowned_branch: false,
            mark_recycled: false,
            dry_run: false,
            parent_lease_id: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanupTaskWorktreeResult {
    pub cleaned: bool,
    pub had_unsaved_work: bool,
    pub content_already_landed: Option<bool>,
    pub reason: Option<String>,
}

pub type BoxRecycleFuture = Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send>>;
pub type WithTaskLockFn = Arc<dyn Fn(String, BoxRecycleFuture) -> BoxRecycleFuture + Send + Sync>;
pub type IsTaskActiveFn = Arc<dyn Fn(&str) -> bool + Send + Sync>;
pub type OnBeforeRecycleTaskFn = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Default)]
pub struct RecycleIdleCleanWorktreesOptions {
    pub active_task_ids: Option<HashSet<String>>,
    pub is_task_active: Option<IsTaskActiveFn>,
    pub with_task_lock: Option<WithTaskLockFn>,
    pub now: Option<i64>,
    pub override_idle_hours: Option<f64>,
    pub on_before_recycle_task: Option<OnBeforeRecycleTaskFn>,
}

#[derive(Debug, Clone, Default)]
pub struct CascadeFastForwardOptions {
    pub exclude_task_id: Option<String>,
    pub target_branch: Option<String>,
    pub target_ref: Option<String>,
    pub target_head: Option<String>,
    pub active_task_ids: Option<HashSet<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncTaskWorktreeResult {
    pub synced: bool,
    pub conflict: bool,
    pub head: String,
    pub message: String,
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

fn is_hex_sha(value: &str) -> bool {
    let len = value.len();
    (7..=64).contains(&len) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn sanitize_ref_tag(tag: &str) -> String {
    let mut out = String::with_capacity(tag.len().min(64));
    for ch in tag.chars() {
        if out.len() >= 64 {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    out
}

fn lock_owner(kind: &str, task_id: Option<&str>) -> CodeRootLockOwner {
    CodeRootLockOwner {
        kind: kind.to_string(),
        task_id: task_id.map(ToString::to_string),
        run_id: None,
    }
}

fn full_worktree_patch(wt: &TaskWorktreeState) -> TaskWorktreePatch {
    TaskWorktreePatch {
        enabled: Some(wt.enabled),
        branch_mode: Some(wt.branch_mode),
        branch_owned: Some(wt.branch_owned),
        path: Some(wt.path.clone()),
        branch: Some(wt.branch.clone()),
        base_branch: Some(wt.base_branch.clone()),
        base_ref: Some(wt.base_ref.clone()),
        base_head: Some(wt.base_head.clone()),
        setup_status: Some(wt.setup_status),
        setup_error: Some(wt.setup_error.clone()),
        copied_files: Some(wt.copied_files.clone()),
        recycled_at: Some(wt.recycled_at),
    }
}

fn std_git_command(cwd: &Path) -> StdCommand {
    let mut cmd = StdCommand::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.arg("-c").arg("core.longpaths=true");
        cmd.creation_flags(0x0800_0000);
    }
    cmd.arg("-C").arg(cwd);
    cmd
}

fn is_git_repo_dir(dir: &Path) -> bool {
    std_git_command(dir)
        .args(["rev-parse", "--is-inside-work-tree"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

async fn is_git_repo_dir_async(dir: &Path) -> bool {
    matches!(
        exec_git_default(dir, &["rev-parse", "--is-inside-work-tree"]).await,
        Ok(res) if res.code == 0
    )
}

fn git_run(cwd: &Path, args: &[&str]) -> Option<String> {
    let out = std_git_command(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn path_to_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

// ---------------------------------------------------------------------------
// Path & Branch Mode Helpers
// ---------------------------------------------------------------------------

pub fn task_worktrees_root_dir() -> PathBuf {
    task_worktrees_root_dir_in_hub(&resolve_hub_base_dir())
}

pub fn task_worktrees_root_dir_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("worktrees")
}

pub fn project_worktree_dir(project_root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    project_worktree_dir_in_hub(&resolve_hub_base_dir(), project_root, task_id)
}

pub fn project_worktree_dir_in_hub(
    hub_dir: &Path,
    project_root: &Path,
    task_id: &str,
) -> MangosteenResult<PathBuf> {
    let base = canonical_root(project_root)?;
    let base_str = path_to_string(&base);
    let proj_hash = &hex::encode(Sha256::digest(base_str.as_bytes()))[..12];
    Ok(task_worktrees_root_dir_in_hub(hub_dir)
        .join(proj_hash)
        .join(task_id))
}

pub fn resolve_task_code_root(
    project_root: &Path,
    worktree: &TaskWorktreeState,
    task_id: Option<&str>,
    opts: ResolveTaskCodeRootOptions,
) -> MangosteenResult<PathBuf> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base)
        && let Some(tid) = task_id
    {
        let hub = opts.hub_dir.unwrap_or_else(resolve_hub_base_dir);
        if opts.create_scratch {
            return ensure_general_task_scratch_dir_in_hub(&hub, tid);
        }
        if let Some(validated) = resolve_validated_task_scratch_dir_in_hub(&hub, tid)? {
            return Ok(validated);
        }
        return general_task_scratch_dir_path_in_hub(&hub, tid);
    }
    if worktree.enabled
        && let Some(ref wt_path) = worktree.path
    {
        let p = Path::new(wt_path);
        if p.exists() {
            return canonical_root(p);
        }
    }
    Ok(base)
}

pub fn resolve_task_branch_mode(wt: &TaskWorktreeState) -> TaskBranchMode {
    if let Some(mode) = wt.branch_mode {
        return mode;
    }
    if wt.enabled {
        TaskBranchMode::Spawn
    } else {
        TaskBranchMode::MainDir
    }
}

/// Dual guardrail determining whether a task's Git branch ref is ephemeral and owned exclusively
/// by this task (safe for `git branch -D` on close/merge/recycle).
/// Attach and main_dir branches ALWAYS return false so user-owned branches are never auto-deleted.
pub fn is_task_owned_ephemeral_branch(wt: &TaskWorktreeState) -> bool {
    static EPHEMERAL_BRANCH_RE: OnceLock<Regex> = OnceLock::new();
    let Some(branch) = wt.branch.as_deref() else {
        return false;
    };
    if branch.is_empty() {
        return false;
    }
    let mode = resolve_task_branch_mode(wt);
    if matches!(mode, TaskBranchMode::Attach | TaskBranchMode::MainDir) {
        return false;
    }
    if wt.branch_owned == Some(false) {
        return false;
    }
    if wt.branch_owned == Some(true) {
        return true;
    }
    let re = EPHEMERAL_BRANCH_RE.get_or_init(|| Regex::new(r"^task/[A-Za-z0-9._-]+$").unwrap());
    re.is_match(branch)
}

// ---------------------------------------------------------------------------
// Config copy & Setup Script
// ---------------------------------------------------------------------------

fn collect_include_file_specs(base: &Path, project_meta: Option<&ProjectMetadata>) -> Vec<String> {
    let mut specs = Vec::new();
    let include_file = base.join(".worktreeinclude");
    if include_file.exists()
        && let Ok(stat) = fs::symlink_metadata(&include_file)
        && !stat.file_type().is_symlink()
        && stat.is_file()
        && let Ok(content) = read_bounded_text(&include_file, 64 * 1024)
    {
        for raw_line in content.lines() {
            let line = raw_line.trim();
            if !line.is_empty() && !line.starts_with('#') {
                specs.push(line.to_string());
            }
        }
    }
    if let Some(copy_files) = project_meta
        .and_then(|m| m.worktree.as_ref())
        .and_then(|w| w.copy_files.as_ref())
    {
        for entry in copy_files {
            let trimmed = entry.trim();
            if !trimmed.is_empty() {
                specs.push(trimmed.to_string());
            }
        }
    }
    let mut seen = HashSet::new();
    let mut deduped = Vec::new();
    for spec in specs {
        if seen.insert(spec.clone()) {
            deduped.push(spec);
            if deduped.len() >= MAX_COPY_FILES {
                break;
            }
        }
    }
    deduped
}

async fn copy_git_ignored_configs_async(
    base: &Path,
    wt_path: &Path,
    project_meta: Option<&ProjectMetadata>,
) -> Vec<String> {
    let specs = collect_include_file_specs(base, project_meta);
    if specs.is_empty() {
        return Vec::new();
    }
    let mut candidates = Vec::new();
    for spec in specs {
        let normalized = spec.replace('\\', "/");
        let rel = normalized.trim_matches('/');
        if rel.is_empty()
            || rel.contains("..")
            || rel.starts_with(".git")
            || rel.starts_with(".mangosteen")
        {
            continue;
        }
        let Ok(full) = resolve_safe_path(base, &[rel]) else {
            continue;
        };
        if !full.exists() {
            continue;
        }
        let Ok(st) = fs::symlink_metadata(&full) else {
            continue;
        };
        if st.file_type().is_symlink() || !st.is_file() || st.len() > MAX_COPY_FILE_BYTES {
            continue;
        }
        candidates.push(rel.to_string());
    }
    if candidates.is_empty() {
        return Vec::new();
    }

    let mut stdin_payload = candidates.join("\0");
    stdin_payload.push('\0');
    let mut ignored = HashSet::new();
    if let Ok(res) = exec_git(
        base,
        &["check-ignore", "--stdin", "-z"],
        10_000,
        Some(&stdin_payload),
        None,
    )
    .await
    {
        let text = res.stdout_lossy();
        for item in text.split('\0').filter(|s| !s.is_empty()) {
            ignored.insert(item.to_string());
        }
    }

    let mut copied = Vec::new();
    for rel in candidates {
        if !ignored.contains(&rel) {
            continue;
        }
        if let (Ok(src), Ok(dest)) = (
            resolve_safe_path(base, &[rel.as_str()]),
            resolve_safe_path(wt_path, &[rel.as_str()]),
        ) && let Ok(bytes) = fs::read(&src)
            && atomic_write_buffer(&dest, &bytes, AtomicWriteOptions::default()).is_ok()
        {
            copied.push(rel);
        }
    }
    copied
}

async fn drain_capped<R: AsyncRead + Unpin>(mut reader: R, cap: usize) -> String {
    let mut collected = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if collected.len() < cap {
                    let take = (cap - collected.len()).min(n);
                    collected.extend_from_slice(&buf[..take]);
                }
            }
        }
    }
    String::from_utf8_lossy(&collected).into_owned()
}

struct SetupScriptRunResult {
    status: TaskWorktreeSetupStatus,
    error: Option<String>,
}

async fn run_setup_script(
    wt_path: &Path,
    project_root: &Path,
    script: &str,
    shell_preference: Option<ProjectShellPreference>,
    timeout_ms: u64,
) -> SetupScriptRunResult {
    let shell = resolve_execution_shell(script, shell_preference, &ShellResolveDeps::default());
    let mut overrides = BTreeMap::new();
    overrides.insert(
        "MANGOSTEEN_PROJECT_ROOT".to_string(),
        Some(path_to_string(project_root)),
    );
    overrides.insert(
        "MANGOSTEEN_WORKTREE_PATH".to_string(),
        Some(path_to_string(wt_path)),
    );
    let env_map = build_sanitized_child_env(&SanitizeEnvOptions {
        purpose: EnvSanitizePurpose::Setup,
        harness: None,
        base_env: None,
        overrides: Some(overrides),
        platform: None,
    });

    let mut cmd = TokioCommand::new(&shell.command);
    cmd.args(&shell.args)
        .current_dir(wt_path)
        .env_clear()
        .envs(&env_map)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_tokio_process_group(&mut cmd);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return SetupScriptRunResult {
                status: TaskWorktreeSetupStatus::Failed,
                error: Some(err.to_string()),
            };
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_task = tokio::spawn(async move {
        match stdout_pipe {
            Some(p) => drain_capped(p, 16_000).await,
            None => String::new(),
        }
    });
    let err_task = tokio::spawn(async move {
        match stderr_pipe {
            Some(p) => drain_capped(p, 16_000).await,
            None => String::new(),
        }
    });

    let wait_res = tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait()).await;
    let (timed_out, exit_code) = match wait_res {
        Ok(Ok(status)) => (false, status.code()),
        Ok(Err(err)) => {
            out_task.abort();
            err_task.abort();
            return SetupScriptRunResult {
                status: TaskWorktreeSetupStatus::Failed,
                error: Some(err.to_string()),
            };
        }
        Err(_) => {
            kill_tokio_child_process_tree(
                &mut child,
                KillProcessTreeOptions {
                    grace_ms: 1_000,
                    ..Default::default()
                },
            )
            .await;
            (true, None)
        }
    };

    let stdout_text = tokio::time::timeout(Duration::from_millis(500), out_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let stderr_text = tokio::time::timeout(Duration::from_millis(500), err_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();

    if !timed_out && exit_code == Some(0) {
        SetupScriptRunResult {
            status: TaskWorktreeSetupStatus::Ok,
            error: None,
        }
    } else if timed_out {
        SetupScriptRunResult {
            status: TaskWorktreeSetupStatus::Failed,
            error: Some("Worktree 初始化脚本执行超时".to_string()),
        }
    } else {
        let mut combined = stdout_text;
        combined.push_str(&stderr_text);
        let clean = sanitize_output(combined.trim(), 2000).text;
        let error = if !clean.is_empty() {
            clean
        } else {
            format!("setupScript exited with code {}", exit_code.unwrap_or(-1))
        };
        SetupScriptRunResult {
            status: TaskWorktreeSetupStatus::Failed,
            error: Some(error),
        }
    }
}

async fn ensure_local_worktree_exclude_async(wt_path: &Path) {
    let Ok(res) = exec_git_default(wt_path, &["rev-parse", "--git-dir"]).await else {
        return;
    };
    if res.code != 0 {
        return;
    }
    let git_dir_raw = res.stdout_lossy().trim().to_string();
    if git_dir_raw.is_empty() {
        return;
    }
    let git_dir_path = Path::new(&git_dir_raw);
    let resolved = if git_dir_path.is_absolute() {
        git_dir_path.to_path_buf()
    } else {
        wt_path.join(git_dir_path)
    };
    let exclude_path = resolved.join("info").join("exclude");
    if let Some(parent) = exclude_path.parent()
        && fs::create_dir_all(parent).is_err()
    {
        return;
    }
    let existing = fs::read_to_string(&exclude_path).unwrap_or_default();
    let lines: Vec<&str> = existing.lines().map(str::trim).collect();
    let mut additions = Vec::new();
    if !lines.contains(&"/.mangosteen/") && !lines.contains(&".mangosteen/") {
        additions.push("/.mangosteen/");
    }
    if !lines.contains(&"/.omp/mangosteen/") {
        additions.push("/.omp/mangosteen/");
    }
    if !additions.is_empty() {
        let sep = if existing.is_empty() || existing.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        let next = format!("{existing}{sep}{}\n", additions.join("\n"));
        let _ = atomic_write_file(&exclude_path, &next, AtomicWriteOptions::default());
    }
}

async fn initialize_worktree(
    base: &Path,
    task_id: &str,
    base_state: TaskWorktreeState,
    project_meta: Option<&ProjectMetadata>,
    setup_opts: &SetupTaskWorktreeOptions,
) -> MangosteenResult<TaskWorktreeState> {
    let wt_path_str = base_state.path.as_deref().ok_or_else(|| {
        MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        )
    })?;
    let wt_path = Path::new(wt_path_str);
    let copied_files = copy_git_ignored_configs_async(base, wt_path, project_meta).await;

    let timeout_ms = setup_opts.timeout_ms.unwrap_or(WORKTREE_SETUP_TIMEOUT_MS);
    let shell_pref = setup_opts
        .shell_preference
        .or_else(|| project_meta.and_then(|m| m.shell));

    let commands: Vec<String> = match &setup_opts.setup_commands {
        Some(cmds) => cmds
            .iter()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .collect(),
        None => project_meta
            .and_then(|m| m.worktree.as_ref())
            .and_then(|w| w.setup_script.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| vec![s.to_string()])
            .unwrap_or_default(),
    };

    let mut setup_status = TaskWorktreeSetupStatus::Skipped;
    let mut setup_error: Option<String> = None;
    for cmd_script in commands {
        let res = run_setup_script(wt_path, base, &cmd_script, shell_pref, timeout_ms).await;
        setup_status = res.status;
        setup_error = res.error;
        if setup_status == TaskWorktreeSetupStatus::Failed {
            break;
        }
    }

    let wt_state = TaskWorktreeState {
        setup_status: Some(setup_status),
        setup_error,
        copied_files: if copied_files.is_empty() {
            None
        } else {
            Some(copied_files)
        },
        ..base_state
    };
    update_task_meta(
        base,
        task_id,
        UpdateTaskMetaPatch {
            worktree: Some(full_worktree_patch(&wt_state)),
            ..Default::default()
        },
        UpdateTaskMetaOptions::default(),
    )
    .await?;
    Ok(wt_state)
}

/// Runs config copying and worktree setup script(s) for an already-mounted task worktree
/// under its worktree write lock, persisting `setupStatus`, `setupError`, and `copiedFiles`.
pub async fn setup_task_worktree(
    project_root: &Path,
    task_id: &str,
    opts: SetupTaskWorktreeOptions,
) -> MangosteenResult<TaskWorktreeState> {
    assert_task_id(task_id)?;
    let base = canonical_root(project_root)?;
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    }
    let code_root = canonical_root(Path::new(wt_path))?;
    let base_clone = base.clone();
    let tid = task_id.to_string();
    with_code_root_lock(
        &code_root,
        CodeRootLockMode::Write,
        lock_owner("worktree:setup", Some(task_id)),
        None,
        |_lease| async move {
            let latest = read_task_state(&base_clone, &tid)?;
            let meta = read_project_meta_or_null(&base_clone)?;
            initialize_worktree(&base_clone, &tid, latest.worktree, meta.as_ref(), &opts).await
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// Strict Base Ref Resolution & Worktree Creation
// ---------------------------------------------------------------------------

struct ResolvedStrictBaseRef {
    branch_name: String,
    full_ref_name: Option<String>,
    oid: String,
}

async fn resolve_strict_base_ref_for_spawn(
    base: &Path,
    project_meta: Option<&ProjectMetadata>,
    opts: &CreateTaskWorktreeOptions,
) -> MangosteenResult<Option<ResolvedStrictBaseRef>> {
    let remote_raw = opts
        .remote
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("origin");
    let safe_remote = validate_git_remote_name(remote_raw)?;

    // 1. Exact ref replay (e.g. remounting a recycled worktree with persisted baseRef).
    if let Some(exact_ref) = opts
        .base_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some(oid) = rev_parse_commit(base, exact_ref).await
    {
        let remote_prefix = format!("refs/remotes/{safe_remote}/");
        let derived_name = opts
            .base_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                opts.branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                exact_ref
                    .strip_prefix("refs/heads/")
                    .or_else(|| exact_ref.strip_prefix(&remote_prefix))
                    .unwrap_or(exact_ref)
                    .to_string()
            });
        return Ok(Some(ResolvedStrictBaseRef {
            branch_name: derived_name,
            full_ref_name: Some(exact_ref.to_string()),
            oid,
        }));
    }

    // 2. Explicitly requested branch: strictly faithful to local vs remote ref (Strategy A).
    let explicit_branch_raw = opts
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            opts.base_branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    if let Some(raw_branch) = explicit_branch_raw {
        let safe_branch = validate_git_branch_name(raw_branch)?;
        if opts.branch_source == Some(BranchRefSource::Remote) {
            let full_ref = format!("refs/remotes/{safe_remote}/{safe_branch}");
            let Some(oid) = rev_parse_commit(base, &full_ref).await else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    format!("未找到远端分支 {safe_remote}/{safe_branch}"),
                ));
            };
            return Ok(Some(ResolvedStrictBaseRef {
                branch_name: safe_branch,
                full_ref_name: Some(full_ref),
                oid,
            }));
        }
        if opts.branch_source == Some(BranchRefSource::Local) {
            let full_ref = format!("refs/heads/{safe_branch}");
            let Some(oid) = rev_parse_commit(base, &full_ref).await else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    format!("未找到本地分支 {safe_branch}"),
                ));
            };
            return Ok(Some(ResolvedStrictBaseRef {
                branch_name: safe_branch,
                full_ref_name: Some(full_ref),
                oid,
            }));
        }
        // Back-compat when only baseBranch string was provided without explicit source.
        let local_ref = format!("refs/heads/{safe_branch}");
        if let Some(local_oid) = rev_parse_commit(base, &local_ref).await {
            return Ok(Some(ResolvedStrictBaseRef {
                branch_name: safe_branch,
                full_ref_name: Some(local_ref),
                oid: local_oid,
            }));
        }
        let remote_ref = format!("refs/remotes/{safe_remote}/{safe_branch}");
        if let Some(remote_oid) = rev_parse_commit(base, &remote_ref).await {
            return Ok(Some(ResolvedStrictBaseRef {
                branch_name: safe_branch,
                full_ref_name: Some(remote_ref),
                oid: remote_oid,
            }));
        }
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到指定的基线分支 {safe_branch}"),
        ));
    }

    // 3. Implicit default: prefer main checkout's current branch, then configured/default branch, then HEAD.
    if let Ok(Some(current_branch)) = read_current_git_branch(base).await {
        let cur_ref = format!("refs/heads/{current_branch}");
        if let Some(cur_oid) = rev_parse_commit(base, &cur_ref).await {
            return Ok(Some(ResolvedStrictBaseRef {
                branch_name: current_branch,
                full_ref_name: Some(cur_ref),
                oid: cur_oid,
            }));
        }
    }

    let fallback_branch = project_meta
        .and_then(|m| m.github.as_ref())
        .and_then(|g| g.default_base_branch.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or(resolve_default_base_branch(base, &safe_remote, true)
            .await
            .ok()
            .flatten())
        .unwrap_or_else(|| "main".to_string());

    let local_fallback_ref = format!("refs/heads/{fallback_branch}");
    if let Some(oid) = rev_parse_commit(base, &local_fallback_ref).await {
        return Ok(Some(ResolvedStrictBaseRef {
            branch_name: fallback_branch,
            full_ref_name: Some(local_fallback_ref),
            oid,
        }));
    }
    let remote_fallback_ref = format!("refs/remotes/{safe_remote}/{fallback_branch}");
    if let Some(oid) = rev_parse_commit(base, &remote_fallback_ref).await {
        return Ok(Some(ResolvedStrictBaseRef {
            branch_name: fallback_branch,
            full_ref_name: Some(remote_fallback_ref),
            oid,
        }));
    }

    let Some(head_oid) = rev_parse_commit(base, "HEAD").await else {
        return Ok(None);
    };
    Ok(Some(ResolvedStrictBaseRef {
        branch_name: fallback_branch,
        full_ref_name: None,
        oid: head_oid,
    }))
}

async fn prepare_target_worktree_dir(base: &Path, wt_path: &Path) {
    if wt_path.exists() {
        let wt_str = path_to_string(wt_path);
        let rm_ok = matches!(
            exec_git(base, &["worktree", "remove", "--force", &wt_str], 30_000, None, None).await,
            Ok(r) if r.code == 0
        );
        if !rm_ok {
            let _ = fs::remove_dir_all(wt_path);
        }
    }
    let _ = exec_git(base, &["worktree", "prune"], 15_000, None, None).await;
}

/// Provisions a dedicated Git worktree for a task (called directly on task creation,
/// or transparently when remounting an idle-recycled worktree).
/// Supports both:
/// - `spawn` (default): creates isolated `task/<shortId>` branch from the exact chosen ref.
/// - `attach`: checks out an existing user branch directly into an isolated worktree without owning its ref.
pub async fn create_task_worktree(
    project_root: &Path,
    task_id: &str,
    opts: CreateTaskWorktreeOptions,
) -> MangosteenResult<TaskWorktreeState> {
    assert_task_id(task_id)?;
    let base = canonical_root(project_root)?;
    let project_meta = read_project_meta_or_null(&base)?;
    let worktree_enabled = !is_general_workspace_meta(project_meta.as_ref())
        && project_meta
            .as_ref()
            .and_then(|m| m.worktree.as_ref())
            .and_then(|w| w.enabled)
            != Some(false);

    if !worktree_enabled || !is_git_repo_dir_async(&base).await {
        let fallback = TaskWorktreeState {
            enabled: false,
            branch_mode: Some(TaskBranchMode::MainDir),
            branch_owned: Some(false),
            path: None,
            branch: None,
            base_branch: None,
            base_ref: None,
            base_head: None,
            setup_status: None,
            setup_error: None,
            copied_files: None,
            recycled_at: None,
        };
        update_task_meta(
            &base,
            task_id,
            UpdateTaskMetaPatch {
                worktree: Some(full_worktree_patch(&fallback)),
                ..Default::default()
            },
            UpdateTaskMetaOptions::default(),
        )
        .await?;
        return Ok(fallback);
    }

    let mode = if opts.branch_mode == Some(TaskBranchMode::Attach) {
        TaskBranchMode::Attach
    } else {
        TaskBranchMode::Spawn
    };
    let remote_raw = opts
        .remote
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("origin");
    let safe_remote = validate_git_remote_name(remote_raw)?;
    let hub_dir = opts.hub_dir.clone().unwrap_or_else(resolve_hub_base_dir);
    let wt_path = project_worktree_dir_in_hub(&hub_dir, &base, task_id)?;
    if let Some(parent) = wt_path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建 Worktree 父目录失败: {err}"),
            )
        })?;
    }
    let canonical_wt_path = match (wt_path.parent(), wt_path.file_name()) {
        (Some(parent), Some(name)) => canonical_root(parent)?.join(name),
        _ => wt_path.clone(),
    };

    let base_outer = base.clone();
    let tid_outer = task_id.to_string();
    let canonical_wt_outer = canonical_wt_path.clone();

    with_code_root_lock(
        &canonical_wt_path,
        CodeRootLockMode::Write,
        lock_owner("worktree:create", Some(task_id)),
        None,
        |_outer_lease| async move {
            enum CreateOutcome {
                Fallback(TaskWorktreeState),
                Mounted(TaskWorktreeState),
            }

            let base_inner = base_outer.clone();
            let tid_inner = tid_outer.clone();
            let project_meta_inner = project_meta.clone();
            let opts_inner = opts.clone();
            let safe_remote_inner = safe_remote.clone();
            let wt_path_inner = wt_path.clone();
            let canonical_wt_inner = canonical_wt_outer.clone();

            let created = with_code_root_lock(
                &base_outer,
                CodeRootLockMode::Write,
                lock_owner("worktree:create", Some(&tid_outer)),
                None,
                |_base_lease| async move {
                    let commit_env = resolve_git_commit_env_async(&base_inner).await;

                    if mode == TaskBranchMode::Attach {
                        let target_branch_raw = opts_inner.branch.as_deref().unwrap_or("").trim();
                        if target_branch_raw.is_empty() {
                            return Err(MangosteenError::new(
                                MangosteenErrorCode::InvalidInput,
                                "续写已有分支模式必须指定目标分支名",
                            ));
                        }
                        let target_branch = validate_git_branch_name(target_branch_raw)?;
                        let source = if opts_inner.branch_source == Some(BranchRefSource::Remote) {
                            BranchRefSource::Remote
                        } else {
                            BranchRefSource::Local
                        };

                        // Check Git single-checkout constraint across main repo and existing active worktrees.
                        let worktrees = list_git_worktrees(&base_inner, true).await?;
                        let canonical_wt_str = path_to_string(&canonical_wt_inner);
                        if let Some(occupant) = worktrees.iter().find(|w| {
                            !(w.prunable && w.missing)
                                && w.branch.as_deref() == Some(target_branch.as_str())
                                && w.path != canonical_wt_str
                        }) {
                            if occupant.is_main {
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::Conflict,
                                    format!(
                                        "分支 {target_branch} 当前正在项目主目录中检出，无法同时在独立 Worktree 挂载；建议改用「主目录直跑」或「新建 Worktree」模式"
                                    ),
                                ));
                            }
                            return Err(MangosteenError::new(
                                MangosteenErrorCode::Conflict,
                                format!(
                                    "分支 {target_branch} 已被其他 Worktree（{}）占用，无法重复挂载；可前往对应任务继续或使用「新建 Worktree」派生子分支",
                                    occupant.path
                                ),
                            ));
                        }

                        let local_ref = format!("refs/heads/{target_branch}");
                        let local_tip = rev_parse_commit(&base_inner, &local_ref).await;
                        let wt_path_str = path_to_string(&wt_path_inner);

                        if source == BranchRefSource::Remote {
                            if local_tip.is_some() {
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::RevisionConflict,
                                    format!(
                                        "本地已存在同名分支 {target_branch}，无法直接从 {safe_remote_inner}/{target_branch} 创建同名续写分支；请选择本地分支续写，或使用「新建 Worktree」"
                                    ),
                                ));
                            }
                            let remote_ref =
                                format!("refs/remotes/{safe_remote_inner}/{target_branch}");
                            if rev_parse_commit(&base_inner, &remote_ref).await.is_none() {
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::NotFound,
                                    format!("未找到远端分支 {safe_remote_inner}/{target_branch}"),
                                ));
                            }
                            prepare_target_worktree_dir(&base_inner, &wt_path_inner).await;
                            let add_res = exec_git(
                                &base_inner,
                                &[
                                    "worktree",
                                    "add",
                                    "--track",
                                    "-b",
                                    &target_branch,
                                    &wt_path_str,
                                    &remote_ref,
                                ],
                                60_000,
                                None,
                                Some(&commit_env),
                            )
                            .await
                            .map_err(|e| {
                                MangosteenError::new(
                                    MangosteenErrorCode::ExecutionFailed,
                                    format!("挂载远端分支 {target_branch} 失败: {e}"),
                                )
                            })?;
                            if add_res.code != 0 {
                                let raw = {
                                    let se = add_res.stderr_lossy();
                                    let so = add_res.stdout_lossy();
                                    if !se.trim().is_empty() {
                                        se.trim().to_string()
                                    } else if !so.trim().is_empty() {
                                        so.trim().to_string()
                                    } else {
                                        format!("exit {}", add_res.code)
                                    }
                                };
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::ExecutionFailed,
                                    format!(
                                        "挂载远端分支 {target_branch} 失败: {}",
                                        sanitize_output(&raw, 600).text
                                    ),
                                ));
                            }
                        } else {
                            if local_tip.is_none() {
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::NotFound,
                                    format!("本地分支 {target_branch} 不存在，无法续写"),
                                ));
                            }
                            prepare_target_worktree_dir(&base_inner, &wt_path_inner).await;
                            let add_res = exec_git(
                                &base_inner,
                                &["worktree", "add", &wt_path_str, &target_branch],
                                60_000,
                                None,
                                Some(&commit_env),
                            )
                            .await
                            .map_err(|e| {
                                MangosteenError::new(
                                    MangosteenErrorCode::ExecutionFailed,
                                    format!("挂载已有分支 {target_branch} 失败: {e}"),
                                )
                            })?;
                            if add_res.code != 0 {
                                let raw = {
                                    let se = add_res.stderr_lossy();
                                    let so = add_res.stdout_lossy();
                                    if !se.trim().is_empty() {
                                        se.trim().to_string()
                                    } else if !so.trim().is_empty() {
                                        so.trim().to_string()
                                    } else {
                                        format!("exit {}", add_res.code)
                                    }
                                };
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::ExecutionFailed,
                                    format!(
                                        "挂载已有分支 {target_branch} 失败: {}",
                                        sanitize_output(&raw, 600).text
                                    ),
                                ));
                            }
                        }

                        let mounted_head = rev_parse_commit(&wt_path_inner, "HEAD")
                            .await
                            .unwrap_or_default();
                        let default_branch = project_meta_inner
                            .as_ref()
                            .and_then(|m| m.github.as_ref())
                            .and_then(|g| g.default_base_branch.as_deref())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .or(resolve_default_base_branch(&base_inner, &safe_remote_inner, true)
                                .await
                                .ok()
                                .flatten());

                        let upstream_base_branch = if let Some(explicit_base) = opts_inner
                            .base_branch
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && *s != target_branch.as_str())
                        {
                            Some(validate_git_branch_name(explicit_base)?)
                        } else {
                            default_branch.filter(|b| b != &target_branch)
                        };

                        let mut upstream_base_ref: Option<String> = None;
                        if let Some(ref ub) = upstream_base_branch {
                            let lref = format!("refs/heads/{ub}");
                            let rref = format!("refs/remotes/{safe_remote_inner}/{ub}");
                            if rev_parse_commit(&base_inner, &lref).await.is_some() {
                                upstream_base_ref = Some(lref);
                            } else if rev_parse_commit(&base_inner, &rref).await.is_some() {
                                upstream_base_ref = Some(rref);
                            }
                        }

                        ensure_local_worktree_exclude_async(&wt_path_inner).await;
                        let existing_task = read_task_state(&base_inner, &tid_inner)?;
                        let effective_base_head = if existing_task.worktree.branch_mode
                            == Some(TaskBranchMode::Attach)
                            && existing_task.worktree.branch.as_deref()
                                == Some(target_branch.as_str())
                            && existing_task.worktree.base_head.is_some()
                        {
                            existing_task.worktree.base_head
                        } else {
                            Some(mounted_head)
                        };

                        return Ok(CreateOutcome::Mounted(TaskWorktreeState {
                            enabled: true,
                            branch_mode: Some(TaskBranchMode::Attach),
                            branch_owned: Some(false),
                            path: Some(path_to_string(&canonical_root(&wt_path_inner)?)),
                            branch: Some(target_branch),
                            base_branch: upstream_base_branch,
                            base_ref: upstream_base_ref,
                            base_head: effective_base_head,
                            setup_status: None,
                            setup_error: None,
                            copied_files: None,
                            recycled_at: None,
                        }));
                    }

                    // Spawn mode: strictly resolve chosen baseline ref and create isolated `task/<shortId>` branch.
                    let resolved = resolve_strict_base_ref_for_spawn(
                        &base_inner,
                        project_meta_inner.as_ref(),
                        &opts_inner,
                    )
                    .await?;
                    let Some(resolved) = resolved else {
                        let fallback_branch = opts_inner
                            .branch
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                opts_inner
                                    .base_branch
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                            })
                            .map(ToString::to_string)
                            .or(resolve_default_base_branch(&base_inner, &safe_remote_inner, true)
                                .await
                                .ok()
                                .flatten())
                            .unwrap_or_else(|| "main".to_string());
                        let fallback = TaskWorktreeState {
                            enabled: false,
                            branch_mode: Some(TaskBranchMode::MainDir),
                            branch_owned: Some(false),
                            path: None,
                            branch: None,
                            base_branch: Some(fallback_branch),
                            base_ref: None,
                            base_head: None,
                            setup_status: None,
                            setup_error: None,
                            copied_files: None,
                            recycled_at: None,
                        };
                        update_task_meta(
                            &base_inner,
                            &tid_inner,
                            UpdateTaskMetaPatch {
                                worktree: Some(full_worktree_patch(&fallback)),
                                ..Default::default()
                            },
                            UpdateTaskMetaOptions::default(),
                        )
                        .await?;
                        return Ok(CreateOutcome::Fallback(fallback));
                    };

                    let short_id = tid_inner.strip_prefix("task-").unwrap_or(&tid_inner);
                    let branch = format!("task/{short_id}");

                    prepare_target_worktree_dir(&base_inner, &wt_path_inner).await;

                    let wt_path_str = path_to_string(&wt_path_inner);
                    let branch_ref = format!("refs/heads/{branch}");
                    let branch_exists = rev_parse_commit(&base_inner, &branch_ref).await.is_some();
                    let add_res = if branch_exists {
                        exec_git(
                            &base_inner,
                            &["worktree", "add", &wt_path_str, &branch],
                            60_000,
                            None,
                            Some(&commit_env),
                        )
                        .await
                    } else {
                        exec_git(
                            &base_inner,
                            &[
                                "worktree",
                                "add",
                                "-b",
                                &branch,
                                &wt_path_str,
                                &resolved.oid,
                            ],
                            60_000,
                            None,
                            Some(&commit_env),
                        )
                        .await
                    }
                    .map_err(|e| {
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("创建 Worktree 失败: {e}"),
                        )
                    })?;

                    if add_res.code != 0 {
                        let raw = {
                            let se = add_res.stderr_lossy();
                            let so = add_res.stdout_lossy();
                            if !se.trim().is_empty() {
                                se.trim().to_string()
                            } else if !so.trim().is_empty() {
                                so.trim().to_string()
                            } else {
                                format!("exit {}", add_res.code)
                            }
                        };
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("创建 Worktree 失败: {}", sanitize_output(&raw, 600).text),
                        ));
                    }

                    ensure_local_worktree_exclude_async(&wt_path_inner).await;
                    Ok(CreateOutcome::Mounted(TaskWorktreeState {
                        enabled: true,
                        branch_mode: Some(TaskBranchMode::Spawn),
                        branch_owned: Some(true),
                        path: Some(path_to_string(&canonical_root(&wt_path_inner)?)),
                        branch: Some(branch),
                        base_branch: Some(resolved.branch_name),
                        base_ref: resolved.full_ref_name,
                        base_head: Some(resolved.oid),
                        setup_status: None,
                        setup_error: None,
                        copied_files: None,
                        recycled_at: None,
                    }))
                },
            )
            .await?;

            let base_state = match created {
                CreateOutcome::Fallback(st) => return Ok(st),
                CreateOutcome::Mounted(st) => st,
            };

            if opts.skip_setup {
                let pending = TaskWorktreeState {
                    setup_status: Some(TaskWorktreeSetupStatus::Pending),
                    ..base_state
                };
                update_task_meta(
                    &base_outer,
                    &tid_outer,
                    UpdateTaskMetaPatch {
                        worktree: Some(full_worktree_patch(&pending)),
                        ..Default::default()
                    },
                    UpdateTaskMetaOptions::default(),
                )
                .await?;
                return Ok(pending);
            }

            let setup_opts = SetupTaskWorktreeOptions {
                setup_commands: None,
                timeout_ms: opts.setup_timeout_ms,
                shell_preference: None,
            };
            initialize_worktree(
                &base_outer,
                &tid_outer,
                base_state,
                project_meta.as_ref(),
                &setup_opts,
            )
            .await
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// Worktree Mounting & Coalescing
// ---------------------------------------------------------------------------

type MountWaiter = watch::Receiver<Option<Arc<MangosteenResult<EnsureTaskWorktreeMountedResult>>>>;

fn in_flight_mounts() -> &'static Mutex<HashMap<String, MountWaiter>> {
    static MAP: OnceLock<Mutex<HashMap<String, MountWaiter>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Ensures a task's worktree is physically mounted before running an agent turn.
/// If the worktree was previously recycled because it was idle with zero changes,
/// this transparently remounts a fresh worktree at the declared baseline.
pub fn ensure_task_worktree_mounted<'a>(
    project_root: &'a Path,
    task_id: &'a str,
    opts: EnsureTaskWorktreeMountedOptions,
) -> Pin<Box<dyn Future<Output = MangosteenResult<EnsureTaskWorktreeMountedResult>> + Send + 'a>> {
    Box::pin(async move {
        let base = canonical_root(project_root)?;
        let state = read_task_state(&base, task_id)?;
        let hub_dir = opts.hub_dir.clone().unwrap_or_else(resolve_hub_base_dir);
        if is_general_workspace(&base) {
            let scratch_dir = ensure_general_task_scratch_dir_in_hub(&hub_dir, task_id)?;
            return Ok(EnsureTaskWorktreeMountedResult {
                code_root: scratch_dir,
                worktree: state.worktree,
                remounted: false,
            });
        }

        if !state.worktree.enabled {
            let expected_branch = state
                .worktree
                .branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(expected) = expected_branch
                && is_git_repo_dir_async(&base).await
            {
                let current_branch = read_current_git_branch(&base).await.ok().flatten();
                if current_branch.as_deref() != Some(expected) {
                    let has_other_active_main_dir_task = match opts.active_task_ids.as_ref() {
                        Some(active) if !active.is_empty() => {
                            read_task_index(&base)?.tasks.iter().any(|t| {
                                t.id != task_id
                                    && active.contains(&t.id)
                                    && t.worktree_path.is_none()
                            })
                        }
                        _ => false,
                    };
                    let local_ref = format!("refs/heads/{expected}");
                    let remote_ref = format!("refs/remotes/origin/{expected}");
                    let has_local = rev_parse_commit(&base, &local_ref).await.is_some();
                    let has_remote = if !has_local {
                        rev_parse_commit(&base, &remote_ref).await.is_some()
                    } else {
                        false
                    };
                    checkout_main_workspace_branch(
                        &base,
                        CheckoutMainBranchInput {
                            branch: expected.to_string(),
                            source: Some(if has_local {
                                BranchRefSource::Local
                            } else if has_remote {
                                BranchRefSource::Remote
                            } else {
                                BranchRefSource::Local
                            }),
                            remote: None,
                            has_active_main_dir_task: has_other_active_main_dir_task,
                        },
                    )
                    .await?;
                }
            }
            return Ok(EnsureTaskWorktreeMountedResult {
                code_root: base,
                worktree: state.worktree,
                remounted: false,
            });
        }

        if let Some(ref wt_path) = state.worktree.path
            && Path::new(wt_path).exists()
        {
            let code_root = canonical_root(Path::new(wt_path))?;
            if !opts.skip_setup
                && state.worktree.setup_status == Some(TaskWorktreeSetupStatus::Pending)
            {
                let base_clone = base.clone();
                let tid = task_id.to_string();
                let expected_path = state.worktree.path.clone();
                let cr_clone = code_root.clone();
                let timeout_ms = opts.setup_timeout_ms;
                return with_code_root_lock(
                    &code_root,
                    CodeRootLockMode::Write,
                    lock_owner("worktree:create", Some(task_id)),
                    None,
                    |_lease| async move {
                        let latest = read_task_state(&base_clone, &tid)?;
                        if latest.worktree.path != expected_path {
                            return Err(MangosteenError::new(
                                MangosteenErrorCode::Conflict,
                                "任务工作树已变更",
                            ));
                        }
                        let ready = if latest.worktree.setup_status
                            == Some(TaskWorktreeSetupStatus::Pending)
                        {
                            let meta = read_project_meta_or_null(&base_clone)?;
                            let setup_opts = SetupTaskWorktreeOptions {
                                setup_commands: None,
                                timeout_ms,
                                shell_preference: None,
                            };
                            initialize_worktree(
                                &base_clone,
                                &tid,
                                latest.worktree,
                                meta.as_ref(),
                                &setup_opts,
                            )
                            .await?
                        } else {
                            latest.worktree
                        };
                        Ok(EnsureTaskWorktreeMountedResult {
                            code_root: cr_clone,
                            worktree: ready,
                            remounted: false,
                        })
                    },
                )
                .await;
            }
            return Ok(EnsureTaskWorktreeMountedResult {
                code_root,
                worktree: state.worktree,
                remounted: false,
            });
        }

        if state.status == TaskStatus::Closed {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidTransition,
                "任务已关闭，请先重新打开后再挂载 Worktree",
            ));
        }

        let mount_key = format!("{}::{task_id}", base.display());
        let (tx_opt, mut rx) = {
            let mut guard = in_flight_mounts().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(&mount_key) {
                (None, existing.clone())
            } else {
                let (tx, rx) = watch::channel(None);
                guard.insert(mount_key.clone(), rx.clone());
                (Some(tx), rx)
            }
        };

        if let Some(tx) = tx_opt {
            let result: MangosteenResult<EnsureTaskWorktreeMountedResult> = async {
                let branch_mode = resolve_task_branch_mode(&state.worktree);
                let mut attach_source = BranchRefSource::Local;
                if branch_mode == TaskBranchMode::Attach
                    && let Some(ref br) = state.worktree.branch
                {
                    let local_ref = format!("refs/heads/{br}");
                    let remote_ref = format!("refs/remotes/origin/{br}");
                    let has_local = rev_parse_commit(&base, &local_ref).await.is_some();
                    if !has_local && rev_parse_commit(&base, &remote_ref).await.is_some() {
                        attach_source = BranchRefSource::Remote;
                    }
                }
                let create_opts = if branch_mode == TaskBranchMode::Attach {
                    CreateTaskWorktreeOptions {
                        branch_mode: Some(TaskBranchMode::Attach),
                        branch: state.worktree.branch.clone(),
                        branch_source: Some(attach_source),
                        base_branch: state.worktree.base_branch.clone(),
                        skip_setup: opts.skip_setup,
                        setup_timeout_ms: opts.setup_timeout_ms,
                        hub_dir: Some(hub_dir.clone()),
                        ..Default::default()
                    }
                } else {
                    CreateTaskWorktreeOptions {
                        branch_mode: Some(TaskBranchMode::Spawn),
                        base_branch: state.worktree.base_branch.clone(),
                        base_ref: state.worktree.base_ref.clone(),
                        skip_setup: opts.skip_setup,
                        setup_timeout_ms: opts.setup_timeout_ms,
                        hub_dir: Some(hub_dir.clone()),
                        ..Default::default()
                    }
                };
                let remounted_state = create_task_worktree(&base, task_id, create_opts).await?;
                let code_root = resolve_task_code_root(
                    &base,
                    &remounted_state,
                    None,
                    ResolveTaskCodeRootOptions {
                        create_scratch: false,
                        hub_dir: Some(hub_dir),
                    },
                )?;
                Ok(EnsureTaskWorktreeMountedResult {
                    code_root,
                    worktree: remounted_state,
                    remounted: true,
                })
            }
            .await;

            let shared = Arc::new(result.clone());
            let _ = tx.send(Some(shared));
            in_flight_mounts()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&mount_key);
            return result;
        }

        // Wait for the in-flight mount owner to complete.
        let waited_res = loop {
            if let Some(val) = rx.borrow().as_ref() {
                break (**val).clone();
            }
            if rx.changed().await.is_err() {
                return ensure_task_worktree_mounted(project_root, task_id, opts).await;
            }
        }?;

        if !opts.skip_setup
            && waited_res.worktree.setup_status == Some(TaskWorktreeSetupStatus::Pending)
        {
            return ensure_task_worktree_mounted(project_root, task_id, opts).await;
        }
        Ok(waited_res)
    })
}

/// Alias for [`ensure_task_worktree_mounted`].
pub async fn ensure_task_worktree(
    project_root: &Path,
    task_id: &str,
    opts: EnsureTaskWorktreeMountedOptions,
) -> MangosteenResult<EnsureTaskWorktreeMountedResult> {
    ensure_task_worktree_mounted(project_root, task_id, opts).await
}

// ---------------------------------------------------------------------------
// Diff Stats, Comparison Base, Upstream Tip, Inspection
// ---------------------------------------------------------------------------

pub async fn parse_git_numstat_async(
    code_root: &Path,
    base_head: Option<&str>,
) -> ParsedGitNumstat {
    let mut additions: u64 = 0;
    let mut deletions: u64 = 0;
    let mut touched: HashSet<String> = HashSet::new();
    let rev = base_head.unwrap_or("HEAD");
    let numstat_args = [
        "diff",
        "--numstat",
        rev,
        "--",
        ".",
        ":(exclude).mangosteen",
        ":(exclude).omp/mangosteen",
    ];
    let untracked_args = [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ".",
        ":(exclude).mangosteen",
        ":(exclude).omp/mangosteen",
    ];

    let (numstat_res, untracked_res) = tokio::join!(
        exec_git_default(code_root, &numstat_args),
        exec_git_default(code_root, &untracked_args),
    );

    if let Ok(res) = numstat_res
        && res.code == 0
    {
        let out = res.stdout_lossy();
        for line in out.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let mut parts = line.split('\t');
            let add_str = parts.next().unwrap_or("");
            let del_str = parts.next().unwrap_or("");
            let file_path = parts.collect::<Vec<_>>().join("\t").trim().to_string();
            if !file_path.is_empty() {
                touched.insert(file_path);
            }
            if let Ok(a) = add_str.parse::<u64>() {
                additions = additions.saturating_add(a);
            }
            if let Ok(d) = del_str.parse::<u64>() {
                deletions = deletions.saturating_add(d);
            }
        }
    }

    if let Ok(res) = untracked_res
        && res.code == 0
    {
        let out = res.stdout_lossy();
        for rel in out
            .split('\0')
            .filter(|p| !p.is_empty() && *p != "node_modules" && !p.starts_with("node_modules/"))
        {
            touched.insert(rel.to_string());
            let full = code_root.join(rel);
            if let Ok(st) = tokio::fs::symlink_metadata(&full).await
                && st.is_file()
                && st.len() <= 512 * 1024
                && let Ok(buf) = tokio::fs::read(&full).await
                && !buf.contains(&0)
            {
                let text = String::from_utf8_lossy(&buf);
                let lines = text.split('\n').count() as u64;
                additions = additions.saturating_add(lines);
            }
        }
    }

    let mut changed_files: Vec<String> = touched.into_iter().collect();
    changed_files.sort();
    ParsedGitNumstat {
        diff_stats: TaskDiffStats {
            additions,
            deletions,
            files_changed: changed_files.len() as u64,
        },
        changed_files,
    }
}

fn matches_declared_base_branch(base_ref: &str, base_branch: &str) -> bool {
    if base_ref == format!("refs/heads/{base_branch}") {
        return true;
    }
    if let Some(rest) = base_ref.strip_prefix("refs/remotes/")
        && let Some(slash_idx) = rest.find('/')
    {
        return slash_idx > 0 && &rest[slash_idx + 1..] == base_branch;
    }
    false
}

fn candidate_base_refs(worktree: &TaskWorktreeState) -> Vec<String> {
    let mut refs = Vec::new();
    let trimmed_ref = worktree.base_ref.as_deref().unwrap_or("").trim();
    let trimmed_branch = worktree.base_branch.as_deref().unwrap_or("").trim();
    if !trimmed_ref.is_empty()
        && (trimmed_branch.is_empty() || matches_declared_base_branch(trimmed_ref, trimmed_branch))
    {
        refs.push(trimmed_ref.to_string());
    }
    if !trimmed_branch.is_empty() {
        let local_ref = format!("refs/heads/{trimmed_branch}");
        let remote_ref = format!("refs/remotes/origin/{trimmed_branch}");
        if !refs.contains(&local_ref) {
            refs.push(local_ref);
        }
        if !refs.contains(&remote_ref) {
            refs.push(remote_ref);
        }
    }
    refs
}

/// Compare with incorporated upstream, not the task's creation commit (sync fallback).
fn task_comparison_base(code_root: &Path, worktree: &TaskWorktreeState) -> Option<String> {
    if resolve_task_branch_mode(worktree) == TaskBranchMode::Attach {
        return worktree.base_head.clone();
    }
    for git_ref in candidate_base_refs(worktree) {
        if let Some(hash) = git_run(code_root, &["merge-base", "HEAD", &git_ref])
            && !hash.is_empty()
        {
            return Some(hash);
        }
    }
    worktree.base_head.clone()
}

/// Compare with incorporated upstream, not the task's creation commit.
pub async fn task_comparison_base_async(
    code_root: &Path,
    worktree: &TaskWorktreeState,
) -> Option<String> {
    if resolve_task_branch_mode(worktree) == TaskBranchMode::Attach {
        return worktree.base_head.clone();
    }
    for git_ref in candidate_base_refs(worktree) {
        if let Ok(res) = exec_git_default(code_root, &["merge-base", "HEAD", &git_ref]).await
            && res.code == 0
        {
            let hash = res.stdout_lossy().trim().to_string();
            if !hash.is_empty() {
                return Some(hash);
            }
        }
    }
    worktree.base_head.clone()
}

/// Resolve the current tip commit hash of the task's declared base branch/ref.
/// When a task explicitly declares `baseBranch` / `baseRef`, never silently fall back to an unrelated
/// checked-out main repo `HEAD` if that branch cannot be resolved.
pub async fn resolve_base_branch_tip_async(
    project_root: &Path,
    base_branch: Option<&str>,
    base_ref: Option<&str>,
) -> Option<String> {
    let base = canonical_root(project_root).ok()?;
    if is_general_workspace(&base) {
        return None;
    }
    let trimmed_ref = base_ref.unwrap_or("").trim();
    let trimmed_branch = base_branch.unwrap_or("").trim();
    if !trimmed_ref.is_empty() || !trimmed_branch.is_empty() {
        let mut candidates = Vec::new();
        if !trimmed_ref.is_empty()
            && (trimmed_branch.is_empty()
                || matches_declared_base_branch(trimmed_ref, trimmed_branch))
        {
            candidates.push(trimmed_ref.to_string());
        }
        if !trimmed_branch.is_empty() {
            let local_ref = format!("refs/heads/{trimmed_branch}");
            let remote_ref = format!("refs/remotes/origin/{trimmed_branch}");
            if !candidates.contains(&local_ref) {
                candidates.push(local_ref);
            }
            if !candidates.contains(&remote_ref) {
                candidates.push(remote_ref);
            }
        }
        for git_ref in candidates {
            if let Some(oid) = rev_parse_commit(&base, &git_ref).await {
                return Some(oid);
            }
        }
        return None;
    }
    rev_parse_commit(&base, "HEAD").await
}

/// Lists repository-relative files modified on the base branch between `from_head` and `to_head`.
pub async fn list_upstream_changed_files(
    project_root: &Path,
    from_head: &str,
    to_head: &str,
    max_files: usize,
) -> Vec<String> {
    if from_head.is_empty() || to_head.is_empty() || from_head == to_head || max_files == 0 {
        return Vec::new();
    }
    let Ok(base) = canonical_root(project_root) else {
        return Vec::new();
    };
    if is_general_workspace(&base) {
        return Vec::new();
    }
    let range = format!("{from_head}..{to_head}");
    let Ok(res) = exec_git_default(&base, &["diff", "--name-only", &range]).await else {
        return Vec::new();
    };
    if res.code != 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for raw_line in res.stdout_lossy().lines() {
        let file = raw_line.trim();
        if file.is_empty() {
            continue;
        }
        out.push(file.to_string());
        if out.len() >= max_files {
            break;
        }
    }
    out
}

pub async fn inspect_task_worktree(
    project_root: &Path,
    task_id: &str,
    opts: InspectTaskWorktreeOptions,
) -> MangosteenResult<TaskWorktreeInspection> {
    let base = canonical_root(project_root)?;
    let state = read_task_state(&base, task_id)?;
    if is_general_workspace(&base) {
        let code_root = resolve_task_code_root(
            &base,
            &state.worktree,
            Some(task_id),
            ResolveTaskCodeRootOptions::default(),
        )?;
        return Ok(TaskWorktreeInspection {
            exists: false,
            is_git_repo: false,
            code_root: path_to_string(&code_root),
            branch: None,
            head: None,
            base_head: None,
            current_base_branch_head: None,
            code_tree_hash: None,
            dirty: false,
            ahead_commits: 0,
            behind_commits: 0,
            has_unsaved_work: false,
            diff_stats: TaskDiffStats::default(),
            changed_files: Some(Vec::new()),
        });
    }

    let wt = &state.worktree;
    let exists = wt.enabled && wt.path.as_deref().is_some_and(|p| Path::new(p).exists());
    let has_own_code_tree = exists || !wt.enabled;
    let code_root = if exists {
        canonical_root(Path::new(wt.path.as_deref().unwrap()))?
    } else {
        base.clone()
    };
    let git_repo = is_git_repo_dir_async(&code_root).await;
    if !git_repo || !has_own_code_tree {
        let diff_stats = TaskDiffStats::default();
        if git_repo && opts.sync_index {
            let _ = update_task_index_diff_stats(
                &base,
                task_id,
                diff_stats,
                UpdateIndexDiffStatsOptions::default(),
            )
            .await;
        }
        return Ok(TaskWorktreeInspection {
            exists,
            is_git_repo: git_repo,
            code_root: path_to_string(&code_root),
            branch: wt.branch.clone(),
            head: None,
            base_head: wt.base_head.clone(),
            current_base_branch_head: None,
            code_tree_hash: None,
            dirty: false,
            ahead_commits: 0,
            behind_commits: 0,
            has_unsaved_work: false,
            diff_stats,
            changed_files: Some(Vec::new()),
        });
    }

    let branch_mode = resolve_task_branch_mode(wt);
    let snap_opts = SnapshotOptions {
        bypass_coalesce: opts.fresh,
    };
    let (snap_res, current_base_branch_head) = tokio::join!(
        observe_git_snapshot(&code_root, snap_opts),
        resolve_base_branch_tip_async(&base, wt.base_branch.as_deref(), wt.base_ref.as_deref()),
    );
    let snap = snap_res.ok().flatten();
    let head = snap
        .as_ref()
        .map(|s| s.head.clone())
        .filter(|h| !h.is_empty());
    let base_head = if exists && head.is_some() {
        task_comparison_base_async(&code_root, wt).await
    } else {
        wt.base_head.clone()
    };

    let mut behind_base = base_head.clone();
    if branch_mode == TaskBranchMode::Attach
        && exists
        && let (Some(h), Some(cur_base)) = (head.as_deref(), current_base_branch_head.as_deref())
    {
        let mb = exec_git_default(&code_root, &["merge-base", h, cur_base])
            .await
            .ok()
            .filter(|r| r.code == 0)
            .map(|r| r.stdout_lossy().trim().to_string())
            .filter(|s| !s.is_empty());
        behind_base = mb;
    }

    let ahead_fut = async {
        match (head.as_deref(), base_head.as_deref()) {
            (Some(h), Some(bh)) if h != bh => {
                count_commits_between(&code_root, bh, h).await.unwrap_or(0)
            }
            _ => 0,
        }
    };
    let behind_fut = async {
        if exists {
            match (behind_base.as_deref(), current_base_branch_head.as_deref()) {
                (Some(bb), Some(cur_tip)) if bb != cur_tip => {
                    count_commits_between(&base, bb, cur_tip).await.unwrap_or(0)
                }
                _ => 0,
            }
        } else {
            0
        }
    };
    let numstat_fut = parse_git_numstat_async(&code_root, base_head.as_deref());

    let (ahead_commits, behind_commits, numstat) = tokio::join!(ahead_fut, behind_fut, numstat_fut);
    let dirty = snap.as_ref().is_some_and(|s| s.dirty);
    let has_unsaved_work = dirty || ahead_commits > 0;
    let code_tree_hash = snap.map(|s| s.fingerprint);

    if opts.sync_index {
        let baseline_head = base_head
            .clone()
            .or_else(|| current_base_branch_head.clone());
        let _ = update_task_index_diff_stats(
            &base,
            task_id,
            numstat.diff_stats,
            UpdateIndexDiffStatsOptions {
                current_code_tree_hash: Some(code_tree_hash.clone()),
                current_base_branch_head: Some(current_base_branch_head.clone()),
                current_baseline_head: Some(baseline_head),
            },
        )
        .await;
    }

    Ok(TaskWorktreeInspection {
        exists,
        is_git_repo: true,
        code_root: path_to_string(&code_root),
        branch: wt.branch.clone(),
        head,
        base_head,
        current_base_branch_head,
        code_tree_hash,
        dirty,
        ahead_commits,
        behind_commits,
        has_unsaved_work,
        diff_stats: numstat.diff_stats,
        changed_files: Some(numstat.changed_files),
    })
}

// ---------------------------------------------------------------------------
// File Overlap Detection
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct OverlapFilesCacheEntry {
    signature: String,
    files: Vec<String>,
}

struct OverlapCache {
    map: HashMap<String, OverlapFilesCacheEntry>,
    order: VecDeque<String>,
}

impl OverlapCache {
    fn new() -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn get(&self, key: &str) -> Option<&OverlapFilesCacheEntry> {
        self.map.get(key)
    }

    fn set(&mut self, key: String, entry: OverlapFilesCacheEntry) {
        if self.map.contains_key(&key)
            && let Some(pos) = self.order.iter().position(|k| k == &key)
        {
            self.order.remove(pos);
        }
        self.map.insert(key.clone(), entry);
        self.order.push_back(key);
        while self.map.len() > MAX_OVERLAP_FILES_CACHE {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
    }
}

fn overlap_files_cache() -> &'static Mutex<OverlapCache> {
    static CACHE: OnceLock<Mutex<OverlapCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(OverlapCache::new()))
}

async fn list_task_overlap_files_fast(project_root: &Path, task_id: &str) -> Vec<String> {
    let Ok(base) = canonical_root(project_root) else {
        return Vec::new();
    };
    let Ok(state) = read_task_state(&base, task_id) else {
        return Vec::new();
    };
    let wt = &state.worktree;
    let Some(ref wt_path) = wt.path else {
        return Vec::new();
    };
    if !wt.enabled || !Path::new(wt_path).exists() {
        return Vec::new();
    }
    let Ok(code_root) = canonical_root(Path::new(wt_path)) else {
        return Vec::new();
    };

    let base_ref = wt.base_branch.as_deref().map(|b| format!("refs/heads/{b}"));

    let head_fut = exec_git_default(&code_root, &["rev-parse", "--verify", "HEAD"]);
    let base_fut = async {
        match base_ref.as_deref() {
            Some(r) => exec_git_default(&code_root, &["rev-parse", "--verify", r])
                .await
                .ok(),
            None => None,
        }
    };
    let status_fut = exec_git_default(
        &code_root,
        &[
            "status",
            "--porcelain",
            "-uall",
            "--",
            ".",
            ":(exclude).mangosteen",
            ":(exclude).omp/mangosteen",
        ],
    );

    let (head_res, base_res, status_res) = tokio::join!(head_fut, base_fut, status_fut);
    let (Ok(head_ok), Ok(status_ok)) = (head_res, status_res) else {
        return inspect_task_worktree(
            &base,
            task_id,
            InspectTaskWorktreeOptions {
                sync_index: false,
                fresh: false,
            },
        )
        .await
        .ok()
        .and_then(|i| i.changed_files)
        .unwrap_or_default();
    };
    if head_ok.code != 0 || status_ok.code != 0 {
        return inspect_task_worktree(
            &base,
            task_id,
            InspectTaskWorktreeOptions {
                sync_index: false,
                fresh: false,
            },
        )
        .await
        .ok()
        .and_then(|i| i.changed_files)
        .unwrap_or_default();
    }

    let head = head_ok.stdout_lossy().trim().to_string();
    let base_tip = base_res
        .filter(|r| r.code == 0)
        .map(|r| r.stdout_lossy().trim().to_string())
        .unwrap_or_else(|| wt.base_head.clone().unwrap_or_default());
    let status_out = status_ok.stdout_lossy();
    let is_clean = status_out.trim().is_empty();

    if is_clean && !base_tip.is_empty() && head == base_tip {
        return Vec::new();
    }

    let cache_key = format!("{}::{task_id}", base.display());
    let sig_input = format!(
        "{head}\0{base_tip}\0{}\0{status_out}",
        wt.base_head.as_deref().unwrap_or("")
    );
    let state_sig = hex::encode(Sha256::digest(sig_input.as_bytes()))[..24].to_string();

    if let Some(cached) = overlap_files_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&cache_key)
        && cached.signature == state_sig
    {
        return cached.files.clone();
    }

    let base_head = task_comparison_base_async(&code_root, wt).await;
    let rev = base_head.as_deref().unwrap_or("HEAD");
    let diff_args = [
        "diff",
        "--name-only",
        rev,
        "--",
        ".",
        ":(exclude).mangosteen",
        ":(exclude).omp/mangosteen",
    ];
    let untracked_args = [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ".",
        ":(exclude).mangosteen",
        ":(exclude).omp/mangosteen",
    ];
    let (diff_res, untracked_res) = tokio::join!(
        exec_git_default(&code_root, &diff_args),
        exec_git_default(&code_root, &untracked_args),
    );

    let mut touched = HashSet::new();
    if let Ok(r) = diff_res
        && r.code == 0
    {
        for line in r.stdout_lossy().lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                touched.insert(trimmed.to_string());
            }
        }
    }
    if let Ok(r) = untracked_res
        && r.code == 0
    {
        for rel in r.stdout_lossy().split('\0') {
            if !rel.is_empty() && rel != "node_modules" && !rel.starts_with("node_modules/") {
                touched.insert(rel.to_string());
            }
        }
    }

    let mut files: Vec<String> = touched.into_iter().collect();
    files.sort();
    overlap_files_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set(
            cache_key,
            OverlapFilesCacheEntry {
                signature: state_sig,
                files: files.clone(),
            },
        );
    files
}

/// Computes file-level overlap warnings across all open tasks in a project that have
/// active code changes. Bounds Git subprocess concurrency and caches unchanged worktrees.
pub async fn detect_worktree_file_overlaps(
    project_root: &Path,
    opts: DetectWorktreeFileOverlapsOptions,
) -> MangosteenResult<BTreeMap<String, Vec<WorktreeFileOverlap>>> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(BTreeMap::new());
    }
    let index = read_task_index(&base)?;
    let candidates: Vec<_> = index
        .tasks
        .into_iter()
        .filter(|entry| {
            entry.status == TaskStatus::Open
                && entry
                    .worktree_path
                    .as_deref()
                    .is_some_and(|p| Path::new(p).exists())
        })
        .collect();
    if candidates.len() < 2 {
        return Ok(BTreeMap::new());
    }

    let default_base = read_project_meta_or_null(&base)?
        .and_then(|m| m.github)
        .and_then(|g| g.default_base_branch)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or(resolve_default_base_branch(&base, "origin", true)
            .await
            .ok()
            .flatten())
        .unwrap_or_else(|| "__default__".to_string());

    let max_workers = opts
        .concurrency
        .unwrap_or(MAX_OVERLAP_SCAN_CONCURRENCY)
        .min(candidates.len())
        .max(1);
    let sem = Arc::new(Semaphore::new(max_workers));

    struct InspectedItem {
        id: String,
        title: String,
        group_key: String,
        files: Vec<String>,
    }

    let mut handles = Vec::with_capacity(candidates.len());
    for entry in candidates {
        let sem = Arc::clone(&sem);
        let base_clone = base.clone();
        let default_base_clone = default_base.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            let files = list_task_overlap_files_fast(&base_clone, &entry.id).await;
            let group_key = entry
                .base_branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| {
                    read_task_state(&base_clone, &entry.id)
                        .ok()
                        .and_then(|st| st.worktree.base_branch)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(default_base_clone)
                });
            InspectedItem {
                id: entry.id,
                title: entry.title,
                group_key,
                files,
            }
        }));
    }

    let mut inspected = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(item) = h.await {
            inspected.push(item);
        }
    }

    let mut file_owners: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for item in inspected {
        for file in item.files {
            let key = format!("{}\0{file}", item.group_key);
            file_owners
                .entry(key)
                .or_default()
                .push((item.id.clone(), item.title.clone()));
        }
    }

    let mut per_task: HashMap<String, HashMap<String, (String, Vec<String>)>> = HashMap::new();
    for (group_file_key, owners) in file_owners {
        if owners.len() < 2 {
            continue;
        }
        let file = group_file_key
            .split_once('\0')
            .map(|(_, f)| f.to_string())
            .unwrap_or(group_file_key);
        for (owner_id, _) in &owners {
            let peer_map = per_task.entry(owner_id.clone()).or_default();
            for (peer_id, peer_title) in &owners {
                if peer_id == owner_id {
                    continue;
                }
                let rec = peer_map
                    .entry(peer_id.clone())
                    .or_insert_with(|| (peer_title.clone(), Vec::new()));
                rec.1.push(file.clone());
            }
        }
    }

    let mut result: BTreeMap<String, Vec<WorktreeFileOverlap>> = BTreeMap::new();
    for (task_id, peer_map) in per_task {
        let mut overlaps: Vec<WorktreeFileOverlap> = peer_map
            .into_iter()
            .map(|(peer_id, (task_title, mut files))| {
                files.sort();
                WorktreeFileOverlap {
                    task_id: peer_id,
                    task_title,
                    files,
                }
            })
            .collect();
        overlaps.sort_by(|a, b| a.task_id.cmp(&b.task_id));
        result.insert(task_id, overlaps);
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// WIP Checkpoints & Rollback
// ---------------------------------------------------------------------------

/// Commits all non-mangosteen working tree edits in a task worktree as an automatic WIP checkpoint.
pub async fn commit_task_wip_checkpoint(
    project_root: &Path,
    task_id: &str,
    label: &str,
    opts: CommitTaskWipCheckpointOptions,
) -> MangosteenResult<CommitTaskWipCheckpointResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(CommitTaskWipCheckpointResult {
            committed: false,
            commit_hash: None,
            error: None,
        });
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Ok(CommitTaskWipCheckpointResult {
            committed: false,
            commit_hash: None,
            error: None,
        });
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Ok(CommitTaskWipCheckpointResult {
            committed: false,
            commit_hash: None,
            error: None,
        });
    }
    let wt = canonical_root(Path::new(wt_path))?;
    let label_owned = if label.is_empty() {
        "turn".to_string()
    } else {
        label.to_string()
    };
    let tid = task_id.to_string();
    let throw_on_error = opts.throw_on_error;
    let wt_lock = wt.clone();

    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Write,
        lock_owner("worktree:wip", Some(task_id)),
        opts.parent_lease_id.as_deref(),
        |_lease| async move {
            let attempt: Result<CommitTaskWipCheckpointResult, String> = async {
                let commit_env = resolve_git_commit_env_async(&wt).await;
                let add_res = exec_git(
                    &wt,
                    &[
                        "add",
                        "-A",
                        "--",
                        ".",
                        ":(exclude).mangosteen",
                        ":(exclude).omp/mangosteen",
                    ],
                    30_000,
                    None,
                    Some(&commit_env),
                )
                .await
                .map_err(|e| e.to_string())?;
                if add_res.code != 0 {
                    let msg = format_exec_error(&add_res.stderr_lossy(), &add_res.stdout_lossy());
                    return Err(if msg.is_empty() {
                        format!("git add exited {}", add_res.code)
                    } else {
                        msg
                    });
                }

                let staged_res = exec_git(
                    &wt,
                    &["diff", "--cached", "--name-only"],
                    15_000,
                    None,
                    Some(&commit_env),
                )
                .await
                .map_err(|e| e.to_string())?;
                if staged_res.code != 0 {
                    let msg =
                        format_exec_error(&staged_res.stderr_lossy(), &staged_res.stdout_lossy());
                    return Err(if msg.is_empty() {
                        format!("git diff --cached exited {}", staged_res.code)
                    } else {
                        msg
                    });
                }
                if staged_res.stdout_lossy().trim().is_empty() {
                    return Ok(CommitTaskWipCheckpointResult {
                        committed: false,
                        commit_hash: None,
                        error: None,
                    });
                }

                let msg = format!("wip({tid}): {label_owned}");
                let commit_res = exec_git(
                    &wt,
                    &["commit", "-m", &msg, "--no-verify"],
                    30_000,
                    None,
                    Some(&commit_env),
                )
                .await
                .map_err(|e| e.to_string())?;
                if commit_res.code != 0 {
                    let detail =
                        format_exec_error(&commit_res.stderr_lossy(), &commit_res.stdout_lossy());
                    return Err(if detail.is_empty() {
                        format!("git commit exited {}", commit_res.code)
                    } else {
                        detail
                    });
                }

                let head_res =
                    exec_git(&wt, &["rev-parse", "HEAD"], 10_000, None, Some(&commit_env))
                        .await
                        .ok();
                let commit_hash = head_res
                    .filter(|r| r.code == 0)
                    .map(|r| r.stdout_lossy().trim().to_string())
                    .filter(|s| !s.is_empty());
                Ok(CommitTaskWipCheckpointResult {
                    committed: true,
                    commit_hash,
                    error: None,
                })
            }
            .await;

            match attempt {
                Ok(res) => Ok(res),
                Err(raw_detail) => {
                    let clean_detail = sanitize_output(&raw_detail, 600).text;
                    if throw_on_error {
                        let suffix = if clean_detail.is_empty() {
                            String::new()
                        } else {
                            format!("：{clean_detail}")
                        };
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("提交工作区改动失败，已保留 Worktree 以防止改动丢失{suffix}"),
                        ));
                    }
                    Ok(CommitTaskWipCheckpointResult {
                        committed: false,
                        commit_hash: None,
                        error: Some(if clean_detail.is_empty() {
                            "git commit 失败".to_string()
                        } else {
                            clean_detail
                        }),
                    })
                }
            }
        },
    )
    .await
}

fn format_exec_error(stderr: &str, stdout: &str) -> String {
    [stderr.trim(), stdout.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn list_task_wip_checkpoints(
    project_root: &Path,
    task_id: &str,
) -> MangosteenResult<Vec<CommitInfo>> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(Vec::new());
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Ok(Vec::new());
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Ok(Vec::new());
    }
    let wt = canonical_root(Path::new(wt_path))?;
    let mut items_by_hash: HashMap<String, CommitInfo> = HashMap::new();

    // 1. Real commits on the task branch ahead of baseHead.
    if let Some(base_head) = task_comparison_base(&wt, &state.worktree) {
        let range = format!("{base_head}..HEAD");
        if let Some(out) = git_run(
            &wt,
            &[
                "log",
                "--format=%H%x00%h%x00%an%x00%ct%x00%s",
                "-n",
                "30",
                &range,
            ],
        ) {
            for line in out.lines() {
                if line.trim().is_empty() {
                    continue;
                }
                let mut parts = line.split('\0');
                let hash = parts.next().unwrap_or("");
                let short_hash = parts.next().unwrap_or("");
                let author = parts.next().unwrap_or("");
                let ts = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
                let subject = parts.collect::<Vec<_>>().join("\0");
                if hash.is_empty() || items_by_hash.contains_key(hash) {
                    continue;
                }
                items_by_hash.insert(
                    hash.to_string(),
                    CommitInfo {
                        hash: hash.to_string(),
                        short_hash: short_hash.to_string(),
                        author: author.to_string(),
                        at: ts.saturating_mul(1000),
                        subject,
                    },
                );
            }
        }
    }

    // 2. Non-intrusive hidden post-turn run snapshots (`refs/mangosteen/run-checkpoints/<taskId>/*`).
    let run_prefix = format!("refs/mangosteen/run-checkpoints/{task_id}/");
    if let Some(out) = git_run(
        &wt,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--count=30",
            "--format=%(objectname)%00%(objectname:short)%00%(authorname)%00%(committerdate:unix)%00%(refname:short)",
            &run_prefix,
        ],
    ) {
        for line in out.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let parts: Vec<&str> = line.split('\0').collect();
            let hash = parts.first().copied().unwrap_or("");
            let short_hash = parts.get(1).copied().unwrap_or("");
            let author = parts.get(2).copied().unwrap_or("");
            let ts = parts
                .get(3)
                .copied()
                .unwrap_or("0")
                .parse::<i64>()
                .unwrap_or(0);
            let ref_short = parts.get(4).copied().unwrap_or("");
            if hash.is_empty() || ref_short.ends_with("-idx") || items_by_hash.contains_key(hash) {
                continue;
            }
            let tag = ref_short
                .rsplit('/')
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or(short_hash);
            items_by_hash.insert(
                hash.to_string(),
                CommitInfo {
                    hash: hash.to_string(),
                    short_hash: short_hash.to_string(),
                    author: if author.is_empty() {
                        "Mangosteen".to_string()
                    } else {
                        author.to_string()
                    },
                    at: ts.saturating_mul(1000),
                    subject: format!("checkpoint({tag})"),
                },
            );
        }
    }

    let mut list: Vec<CommitInfo> = items_by_hash.into_values().collect();
    list.sort_by_key(|a| std::cmp::Reverse(a.at));
    list.truncate(30);
    Ok(list)
}

pub async fn rollback_task_to_wip_checkpoint(
    project_root: &Path,
    task_id: &str,
    target_commit: &str,
) -> MangosteenResult<RollbackTaskWipResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持 Worktree 回滚操作",
        ));
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    }
    if !is_hex_sha(target_commit) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的检查点 Commit SHA",
        ));
    }
    let wt = canonical_root(Path::new(wt_path))?;

    // Detect synthetic hidden run-checkpoint snapshots so we NEVER `git reset --hard` HEAD onto a
    // synthetic `mgs-wip-snapshot` commit; restore via `restore_task_worktree_to_checkpoint` instead.
    let mut is_synthetic_snapshot = false;
    let mut matching_run_ref: Option<String> = None;
    if let Some(subj) = git_run(&wt, &["log", "-1", "--format=%s", target_commit])
        && subj == "mgs-wip-snapshot"
    {
        is_synthetic_snapshot = true;
    }
    let run_refs =
        list_refs_with_prefix(&wt, &format!("refs/mangosteen/run-checkpoints/{task_id}/"));
    for ref_name in run_refs {
        if ref_name.ends_with("-idx") {
            continue;
        }
        if let Some(oid) = git_run(&wt, &["rev-parse", "--verify", &ref_name])
            && (oid == target_commit || oid.starts_with(target_commit))
        {
            matching_run_ref = Some(ref_name);
            break;
        }
    }

    if is_synthetic_snapshot {
        let parent_spec = format!("{target_commit}^1^{{commit}}");
        let real_base_head =
            git_run(&wt, &["rev-parse", "--verify", &parent_spec]).filter(|p| is_hex_sha(p));
        let index_tree = matching_run_ref.as_deref().and_then(|r| {
            let idx_ref = format!("{r}-idx");
            git_run(&wt, &["rev-parse", "--verify", &idx_ref]).filter(|p| is_hex_sha(p))
        });
        let restored = restore_task_worktree_to_checkpoint(
            &base,
            task_id,
            RestoreTaskWorktreeToCheckpointOptions {
                git_commit: target_commit.to_string(),
                base_head: real_base_head,
                worktree_base_head: None,
                index_tree,
                parent_lease_id: None,
            },
        )
        .await?;
        return Ok(RollbackTaskWipResult {
            head: restored.head,
            diff_stats: restored.diff_stats,
        });
    }

    let base_clone = base.clone();
    let tid = task_id.to_string();
    let target_owned = target_commit.to_string();
    let wt_state = state.worktree.clone();
    let wt_lock = wt.clone();
    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Write,
        lock_owner("worktree:rollback", Some(task_id)),
        None,
        |_lease| async move {
            let env = resolve_git_commit_env_async(&wt).await;
            let reset_res = exec_git(
                &wt,
                &["reset", "--hard", &target_owned],
                30_000,
                None,
                Some(&env),
            )
            .await
            .map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("回滚检查点失败: {e}"),
                )
            })?;
            if reset_res.code != 0 {
                let detail = reset_res.stderr_lossy().trim().to_string();
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "回滚检查点失败: {}",
                        if detail.is_empty() {
                            format!("git reset exited {}", reset_res.code)
                        } else {
                            detail
                        }
                    ),
                ));
            }
            let clean_res = exec_git(
                &wt,
                &["clean", "-fd", "-e", ".mangosteen", "-e", ".omp/mangosteen"],
                30_000,
                None,
                Some(&env),
            )
            .await
            .map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("回滚检查点失败: {e}"),
                )
            })?;
            if clean_res.code != 0 {
                let detail = clean_res.stderr_lossy().trim().to_string();
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "回滚检查点失败: {}",
                        if detail.is_empty() {
                            format!("git clean exited {}", clean_res.code)
                        } else {
                            detail
                        }
                    ),
                ));
            }

            let head = rev_parse_commit(&wt, "HEAD")
                .await
                .unwrap_or_else(|| target_owned.clone());
            let base_head = task_comparison_base_async(&wt, &wt_state).await;
            let numstat = parse_git_numstat_async(&wt, base_head.as_deref()).await;
            update_task_index_diff_stats(
                &base_clone,
                &tid,
                numstat.diff_stats,
                UpdateIndexDiffStatsOptions::default(),
            )
            .await?;
            Ok(RollbackTaskWipResult {
                head,
                diff_stats: numstat.diff_stats,
            })
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// Snapshot Ref Pinning & Pruning
// ---------------------------------------------------------------------------

async fn pin_worktree_snapshot_ref_async(
    wt: &Path,
    ref_name: &str,
    commit_oid: &str,
    strict: bool,
) -> MangosteenResult<()> {
    let attempt: Result<(), String> = async {
        let env = resolve_git_commit_env_async(wt).await;
        let update_res = exec_git(
            wt,
            &["update-ref", ref_name, commit_oid],
            15_000,
            None,
            Some(&env),
        )
        .await
        .map_err(|e| e.to_string())?;
        if update_res.code != 0 {
            let detail = update_res.stderr_lossy().trim().to_string();
            return Err(if detail.is_empty() {
                format!("git update-ref exited {}", update_res.code)
            } else {
                detail
            });
        }
        if strict {
            let verify_res = exec_git_default(wt, &["rev-parse", "--verify", ref_name])
                .await
                .map_err(|e| e.to_string())?;
            let verified = if verify_res.code == 0 {
                verify_res.stdout_lossy().trim().to_string()
            } else {
                String::new()
            };
            if verified != commit_oid {
                return Err(format!(
                    "ref {ref_name} mismatch ({verified} !== {commit_oid})"
                ));
            }
        }
        Ok(())
    }
    .await;

    if let Err(msg) = attempt
        && strict
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("固定快照备份失败，已中止回退以防止数据丢失: {msg}"),
        ));
    }
    Ok(())
}

pub fn delete_worktree_snapshot_ref(wt: &Path, ref_name: &str) {
    let env = resolve_git_commit_env(wt);
    let _ = std_git_command(wt)
        .args(["update-ref", "-d", ref_name])
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();
}

fn list_refs_with_prefix(git_dir: &Path, prefix: &str) -> Vec<String> {
    let Some(out) = git_run(git_dir, &["for-each-ref", "--format=%(refname)", prefix]) else {
        return Vec::new();
    };
    out.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(ToString::to_string)
        .collect()
}

/// Deletes checkpoint refs under `refs/mangosteen/checkpoints/<taskId>/` that are no longer
/// retained by either active task messages or surviving undo backups.
pub fn prune_task_checkpoint_refs(
    project_root: &Path,
    task_id: &str,
    keep_ref_names: &HashSet<String>,
) {
    let Ok(base) = canonical_root(project_root) else {
        return;
    };
    if is_general_workspace(&base) || !is_git_repo_dir(&base) {
        return;
    }
    let prefix = format!("refs/mangosteen/checkpoints/{task_id}/");
    for ref_name in list_refs_with_prefix(&base, &prefix) {
        if !keep_ref_names.contains(&ref_name) {
            delete_worktree_snapshot_ref(&base, &ref_name);
        }
    }
}

pub fn review_ref_name(task_id: &str, run_id: &str) -> MangosteenResult<String> {
    assert_task_id(task_id)?;
    let safe_tag = sanitize_ref_tag(run_id);
    Ok(format!("refs/mangosteen/reviews/{task_id}/{safe_tag}"))
}

pub fn prune_task_review_refs(
    project_root: &Path,
    task_id: &str,
    keep_ref_names: &HashSet<String>,
) {
    let Ok(base) = canonical_root(project_root) else {
        return;
    };
    if is_general_workspace(&base) || !is_git_repo_dir(&base) {
        return;
    }
    let prefix = format!("refs/mangosteen/reviews/{task_id}/");
    for ref_name in list_refs_with_prefix(&base, &prefix) {
        if !keep_ref_names.contains(&ref_name) {
            delete_worktree_snapshot_ref(&base, &ref_name);
        }
    }
}

/// Deletes ephemeral run-checkpoint and review snapshot refs for a task while preserving
/// message checkpoints (`checkpoints/`) and undo backups (`rewind-backups/`) so reopening
/// a closed task retains full Rewind capability across Git GC.
pub fn delete_ephemeral_task_snapshot_refs(project_root: &Path, task_id: &str) {
    let Ok(base) = canonical_root(project_root) else {
        return;
    };
    if is_general_workspace(&base) || !is_git_repo_dir(&base) {
        return;
    }
    for prefix in [
        format!("refs/mangosteen/run-checkpoints/{task_id}/"),
        format!("refs/mangosteen/reviews/{task_id}/"),
    ] {
        for ref_name in list_refs_with_prefix(&base, &prefix) {
            delete_worktree_snapshot_ref(&base, &ref_name);
        }
    }
}

// ---------------------------------------------------------------------------
// Checkpoint, Run, Review & Durable Backup Capture / Restore
// ---------------------------------------------------------------------------

/// Captures the staged Git index as a GC-safe commit object ONLY when staged changes differ from HEAD.
/// Preserves staged vs unstaged splits losslessly on rewind & undo.
async fn capture_staged_index_commit(wt: &Path, base_head: &str) -> Option<String> {
    let diff_cached = exec_git_default(
        wt,
        &[
            "diff",
            "--cached",
            "--quiet",
            "--",
            ".",
            ":(exclude).mangosteen",
            ":(exclude).omp/mangosteen",
            ":(exclude)node_modules",
        ],
    )
    .await
    .ok()?;
    // Exit code 0 => index matches HEAD; exit code 1 => staged differences exist.
    if diff_cached.code != 1 {
        return None;
    }
    let write_res = exec_git_default(wt, &["write-tree"]).await.ok()?;
    if write_res.code != 0 {
        return None;
    }
    let index_tree_oid = write_res.stdout_lossy().trim().to_string();
    if !is_hex_sha(&index_tree_oid) {
        return None;
    }
    let env = resolve_git_commit_env(wt);
    let commit_res = exec_git(
        wt,
        &[
            "commit-tree",
            &index_tree_oid,
            "-p",
            base_head,
            "-m",
            "mgs-index-snapshot",
        ],
        10_000,
        None,
        Some(&env),
    )
    .await
    .ok()?;
    if commit_res.code != 0 {
        return None;
    }
    let commit_oid = commit_res.stdout_lossy().trim().to_string();
    is_hex_sha(&commit_oid).then_some(commit_oid)
}

/// Captures a non-intrusive post-turn working tree snapshot under a dedicated ref namespace
/// (`refs/mangosteen/run-checkpoints/<taskId>/<runId>`) without touching `HEAD` or `.git/index`.
pub async fn capture_task_run_checkpoint(
    project_root: &Path,
    task_id: &str,
    run_id: &str,
    opts: CaptureTaskRunCheckpointOptions,
) -> MangosteenResult<CapturedRunCheckpoint> {
    let empty = CapturedRunCheckpoint {
        captured: false,
        commit_oid: None,
        base_head: None,
        index_tree: None,
        ref_name: None,
        code_tree_hash: None,
    };
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(empty);
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Ok(empty);
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Ok(empty);
    }
    let wt = canonical_root(Path::new(wt_path))?;
    if !is_git_repo_dir_async(&wt).await {
        return Ok(empty);
    }

    let tid = task_id.to_string();
    let run_id_owned = run_id.to_string();
    let wt_lock = wt.clone();
    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Read,
        lock_owner("worktree:run_checkpoint", Some(task_id)),
        opts.parent_lease_id.as_deref(),
        |_lease| async move {
            let snap = observe_git_snapshot(&wt, SnapshotOptions::default())
                .await
                .ok()
                .flatten();
            let base_head = snap
                .as_ref()
                .map(|s| s.head.clone())
                .filter(|h| is_hex_sha(h));
            let Some(base_head) = base_head else {
                return Ok(CapturedRunCheckpoint {
                    code_tree_hash: snap.map(|s| s.fingerprint),
                    ..empty
                });
            };
            let snapshot_commit = capture_working_tree_tree_oid(
                &wt,
                &base_head,
                CaptureWorkingTreeOptions::default(),
            )
            .await
            .unwrap_or_default();
            let commit_oid = if is_hex_sha(&snapshot_commit) {
                snapshot_commit
            } else {
                base_head.clone()
            };
            let index_commit = capture_staged_index_commit(&wt, &base_head).await;
            let safe_tag = sanitize_ref_tag(&run_id_owned);
            let ref_name = format!("refs/mangosteen/run-checkpoints/{tid}/{safe_tag}");
            let _ = pin_worktree_snapshot_ref_async(&wt, &ref_name, &commit_oid, false).await;
            if let Some(ref idx) = index_commit {
                let idx_ref = format!("{ref_name}-idx");
                let _ = pin_worktree_snapshot_ref_async(&wt, &idx_ref, idx, false).await;
            }
            Ok(CapturedRunCheckpoint {
                captured: true,
                commit_oid: Some(commit_oid),
                base_head: Some(base_head),
                index_tree: index_commit,
                ref_name: Some(ref_name),
                code_tree_hash: snap.map(|s| s.fingerprint),
            })
        },
    )
    .await
}

/// Captures a GC-pinned working tree snapshot at the start of a `/review` run under
/// `refs/mangosteen/reviews/<taskId>/<runId>` so subsequent incremental reviews work
/// accurately even when the task worktree has uncommitted edits.
pub async fn capture_task_review_snapshot(
    project_root: &Path,
    task_id: &str,
    run_id: &str,
    opts: CaptureTaskReviewSnapshotOptions,
) -> MangosteenResult<CapturedReviewSnapshot> {
    let empty = CapturedReviewSnapshot {
        commit_oid: None,
        base_head: None,
        ref_name: None,
    };
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(empty);
    }
    let state = read_task_state(&base, task_id)?;
    let code_root = resolve_task_code_root(
        &base,
        &state.worktree,
        Some(task_id),
        ResolveTaskCodeRootOptions::default(),
    )?;
    if !code_root.exists() || !is_git_repo_dir_async(&code_root).await {
        return Ok(empty);
    }

    let snap = observe_git_snapshot(
        &code_root,
        SnapshotOptions {
            bypass_coalesce: true,
        },
    )
    .await
    .ok()
    .flatten();
    let Some(base_head) = snap
        .as_ref()
        .map(|s| s.head.clone())
        .filter(|h| is_hex_sha(h))
    else {
        return Ok(empty);
    };

    let commit_oid = capture_working_tree_tree_oid(
        &code_root,
        &base_head,
        CaptureWorkingTreeOptions {
            strict: true,
            strip_excluded_dirs: true,
        },
    )
    .await?;

    let (after_res, fp_res) = tokio::join!(
        observe_git_snapshot(
            &code_root,
            SnapshotOptions {
                bypass_coalesce: true
            }
        ),
        compute_commit_content_tree_fingerprint(&code_root, &commit_oid),
    );
    let after = after_res.ok().flatten();
    let fingerprint = fp_res.ok().flatten();
    if fingerprint.is_none()
        || after.as_ref().map(|a| a.head.as_str()) != Some(base_head.as_str())
        || after.as_ref().map(|a| a.fingerprint.as_str()) != fingerprint.as_deref()
        || snap.as_ref().map(|s| s.fingerprint.as_str()) != fingerprint.as_deref()
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            "捕获期间代码有变化，请等待工作区稳定后重新审查",
        ));
    }

    let ref_name = review_ref_name(task_id, run_id)?;
    if !opts.defer_pin {
        pin_worktree_snapshot_ref_async(&code_root, &ref_name, &commit_oid, true).await?;
    }
    Ok(CapturedReviewSnapshot {
        commit_oid: Some(commit_oid),
        base_head: Some(base_head),
        ref_name: Some(ref_name),
    })
}

/// Captures the exact working tree state (including uncommitted user edits and separate staged index
/// state when present) before a user turn executes, without mutating the branch history or index.
pub async fn capture_task_worktree_checkpoint(
    project_root: &Path,
    task_id: &str,
    ref_tag: &str,
    opts: CaptureTaskWorktreeCheckpointOptions,
) -> MangosteenResult<CapturedWorktreeCheckpoint> {
    let empty = CapturedWorktreeCheckpoint {
        git_commit: None,
        base_head: None,
        worktree_base_head: None,
        index_tree: None,
        ref_name: None,
        code_tree_hash: None,
    };
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(empty);
    }
    let state = read_task_state(&base, task_id)?;
    let persisted_worktree_base_head = state.worktree.base_head.clone();

    let wt_exists = state.worktree.enabled
        && state
            .worktree
            .path
            .as_deref()
            .is_some_and(|p| Path::new(p).exists());
    if !wt_exists {
        // Recycled clean worktree fallback: pin the branch head from the main repo if available.
        if state.worktree.enabled
            && let Some(ref br) = state.worktree.branch
            && is_git_repo_dir_async(&base).await
        {
            let branch_ref = format!("refs/heads/{br}");
            if let Some(branch_head) = rev_parse_commit(&base, &branch_ref).await {
                let safe_tag = sanitize_ref_tag(ref_tag);
                let ref_name = format!("refs/mangosteen/checkpoints/{task_id}/{safe_tag}");
                let _ =
                    pin_worktree_snapshot_ref_async(&base, &ref_name, &branch_head, false).await;
                return Ok(CapturedWorktreeCheckpoint {
                    git_commit: Some(branch_head.clone()),
                    base_head: Some(branch_head),
                    worktree_base_head: persisted_worktree_base_head,
                    index_tree: None,
                    ref_name: Some(ref_name),
                    code_tree_hash: None,
                });
            }
        }
        return Ok(CapturedWorktreeCheckpoint {
            worktree_base_head: persisted_worktree_base_head,
            ..empty
        });
    }

    let wt = canonical_root(Path::new(state.worktree.path.as_deref().unwrap()))?;
    if !is_git_repo_dir_async(&wt).await {
        return Ok(CapturedWorktreeCheckpoint {
            worktree_base_head: persisted_worktree_base_head,
            ..empty
        });
    }

    let tid = task_id.to_string();
    let tag_owned = ref_tag.to_string();
    let run_capture = |wt_dir: PathBuf,
                       tid: String,
                       tag_owned: String,
                       persisted_wbh: Option<String>| async move {
        let snap = observe_git_snapshot(&wt_dir, SnapshotOptions::default())
            .await
            .ok()
            .flatten();
        let Some(base_head) = snap
            .as_ref()
            .map(|s| s.head.clone())
            .filter(|h| is_hex_sha(h))
        else {
            return Ok(CapturedWorktreeCheckpoint {
                git_commit: None,
                base_head: None,
                worktree_base_head: persisted_wbh,
                index_tree: None,
                ref_name: None,
                code_tree_hash: snap.map(|s| s.fingerprint),
            });
        };
        let snapshot_commit = capture_working_tree_tree_oid(
            &wt_dir,
            &base_head,
            CaptureWorkingTreeOptions::default(),
        )
        .await
        .unwrap_or_default();
        let valid_commit = if is_hex_sha(&snapshot_commit) {
            snapshot_commit
        } else {
            base_head.clone()
        };
        let index_commit = capture_staged_index_commit(&wt_dir, &base_head).await;
        let safe_tag = sanitize_ref_tag(&tag_owned);
        let ref_name = format!("refs/mangosteen/checkpoints/{tid}/{safe_tag}");
        let _ = pin_worktree_snapshot_ref_async(&wt_dir, &ref_name, &valid_commit, false).await;
        if let Some(ref idx) = index_commit {
            let idx_ref = format!("{ref_name}-idx");
            let _ = pin_worktree_snapshot_ref_async(&wt_dir, &idx_ref, idx, false).await;
        }
        Ok(CapturedWorktreeCheckpoint {
            git_commit: Some(valid_commit),
            base_head: Some(base_head),
            worktree_base_head: persisted_wbh,
            index_tree: index_commit,
            ref_name: Some(ref_name),
            code_tree_hash: snap.map(|s| s.fingerprint),
        })
    };

    if opts.skip_lock {
        run_capture(wt, tid, tag_owned, persisted_worktree_base_head).await
    } else {
        let wt_clone = wt.clone();
        with_code_root_lock(
            &wt,
            CodeRootLockMode::Read,
            lock_owner("worktree:checkpoint", Some(task_id)),
            None,
            |_lease| run_capture(wt_clone, tid, tag_owned, persisted_worktree_base_head),
        )
        .await
    }
}

/// Computes the diff stats & affected file list between a target checkpoint commit and the current
/// live worktree (including uncommitted edits).
pub async fn preview_task_worktree_diff_against_commit(
    project_root: &Path,
    task_id: &str,
    target_commit: &str,
) -> MangosteenResult<WorktreeCommitDiffPreview> {
    let empty = WorktreeCommitDiffPreview {
        valid: false,
        affected_files: Vec::new(),
        diff_stats: TaskDiffStats::default(),
    };
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) || !is_hex_sha(target_commit) {
        return Ok(empty);
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Ok(empty);
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Ok(empty);
    }
    let wt = canonical_root(Path::new(wt_path))?;
    let target_owned = target_commit.to_string();
    let wt_lock = wt.clone();

    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Read,
        lock_owner("worktree:rewind-preview", Some(task_id)),
        None,
        |_lease| async move {
            let spec = format!("{target_owned}^{{commit}}");
            let verify_ok = matches!(
                exec_git_default(&wt, &["cat-file", "-e", &spec]).await,
                Ok(r) if r.code == 0
            );
            if !verify_ok {
                return Ok(empty);
            }
            let current_snapshot =
                capture_working_tree_tree_oid(&wt, "HEAD", CaptureWorkingTreeOptions::default())
                    .await
                    .unwrap_or_default();
            if !is_hex_sha(&current_snapshot) {
                return Ok(WorktreeCommitDiffPreview {
                    valid: true,
                    affected_files: Vec::new(),
                    diff_stats: TaskDiffStats::default(),
                });
            }

            let status_args = [
                "diff",
                "--name-status",
                &target_owned,
                &current_snapshot,
                "--",
                ".",
                ":(exclude).mangosteen",
                ":(exclude).omp/mangosteen",
            ];
            let numstat_args = [
                "diff",
                "--numstat",
                &target_owned,
                &current_snapshot,
                "--",
                ".",
                ":(exclude).mangosteen",
                ":(exclude).omp/mangosteen",
            ];
            let (status_res, numstat_res) = tokio::join!(
                exec_git_default(&wt, &status_args),
                exec_git_default(&wt, &numstat_args),
            );

            let mut status_by_path: HashMap<String, String> = HashMap::new();
            if let Ok(r) = status_res
                && r.code == 0
            {
                for raw_line in r.stdout_lossy().lines() {
                    let line = raw_line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    let parts: Vec<&str> = line.split('\t').collect();
                    let st = parts
                        .first()
                        .copied()
                        .unwrap_or("M")
                        .chars()
                        .next()
                        .map(|c| c.to_string())
                        .unwrap_or_else(|| "M".to_string());
                    let file_path = if parts.len() >= 3 {
                        parts[2]
                    } else if parts.len() >= 2 {
                        parts[1]
                    } else {
                        ""
                    };
                    if !file_path.is_empty() {
                        status_by_path.insert(file_path.to_string(), st);
                    }
                }
            }

            let mut affected_files = Vec::new();
            let mut additions: u64 = 0;
            let mut deletions: u64 = 0;
            if let Ok(r) = numstat_res
                && r.code == 0
            {
                for raw_line in r.stdout_lossy().lines() {
                    let line = raw_line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    let parts: Vec<&str> = line.split('\t').collect();
                    if parts.len() < 3 {
                        continue;
                    }
                    let add = if parts[0] == "-" {
                        0
                    } else {
                        parts[0].parse::<u64>().unwrap_or(0)
                    };
                    let del = if parts[1] == "-" {
                        0
                    } else {
                        parts[1].parse::<u64>().unwrap_or(0)
                    };
                    let file_path = parts[2..].join("\t");
                    additions = additions.saturating_add(add);
                    deletions = deletions.saturating_add(del);
                    let status = status_by_path
                        .get(&file_path)
                        .cloned()
                        .unwrap_or_else(|| "M".to_string());
                    affected_files.push(TaskRewindAffectedFile {
                        path: file_path,
                        status,
                        additions: add,
                        deletions: del,
                    });
                }
            }

            Ok(WorktreeCommitDiffPreview {
                valid: true,
                diff_stats: TaskDiffStats {
                    additions,
                    deletions,
                    files_changed: affected_files.len() as u64,
                },
                affected_files,
            })
        },
    )
    .await
}

/// Captures and strictly verifies a durable Git backup (working tree + separate staged index)
/// BEFORE any destructive worktree reset occurs. Returns `Err` on any capture or ref-pin failure.
pub async fn capture_worktree_durable_backup(
    project_root: &Path,
    task_id: &str,
    backup_ref_tag: &str,
    opts: CaptureWorktreeDurableBackupOptions,
) -> MangosteenResult<WorktreeDurableBackup> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持 Worktree 备份",
        ));
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    }
    let wt = canonical_root(Path::new(wt_path))?;
    let tid = task_id.to_string();
    let tag_owned = backup_ref_tag.to_string();
    let wt_lock = wt.clone();

    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Read,
        lock_owner("worktree:backup", Some(task_id)),
        opts.parent_lease_id.as_deref(),
        |_lease| async move {
            let observed = observe_git_snapshot_with_entries(
                &wt,
                SnapshotOptions {
                    bypass_coalesce: true,
                },
            )
            .await
            .ok()
            .flatten();
            let cur_head = git_run(&wt, &["rev-parse", "HEAD"]).unwrap_or_default();
            if !is_hex_sha(&cur_head) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "无法读取当前 Worktree HEAD，已中止回退以防止数据丢失",
                ));
            }
            let snapshot_commit = capture_working_tree_tree_oid(
                &wt,
                &cur_head,
                CaptureWorkingTreeOptions {
                    strict: true,
                    strip_excluded_dirs: false,
                },
            )
            .await?;
            if !is_hex_sha(&snapshot_commit) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "生成回退前工作区快照失败，已中止回退",
                ));
            }
            let has_non_excluded_dirty = observed.as_ref().is_some_and(|obs| {
                obs.entries
                    .iter()
                    .any(|e| !is_excluded_git_path(&e.path, &[]))
            });
            if has_non_excluded_dirty && snapshot_commit == cur_head {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "未能可靠快照当前未提交改动，已中止回退以防止数据丢失",
                ));
            }
            let spec = format!("{snapshot_commit}^{{commit}}");
            let verify_ok = matches!(
                exec_git_default(&wt, &["cat-file", "-e", &spec]).await,
                Ok(r) if r.code == 0
            );
            if !verify_ok {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "回退前快照对象校验失败，已中止回退",
                ));
            }

            let index_commit = capture_staged_index_commit(&wt, &cur_head).await;
            let safe_tag = sanitize_ref_tag(&tag_owned);
            let backup_ref_name = format!("refs/mangosteen/rewind-backups/{tid}/{safe_tag}");
            pin_worktree_snapshot_ref_async(&wt, &backup_ref_name, &snapshot_commit, true).await?;

            let mut index_backup_ref_name = None;
            if let Some(ref idx) = index_commit {
                let idx_ref = format!("{backup_ref_name}-idx");
                pin_worktree_snapshot_ref_async(&wt, &idx_ref, idx, true).await?;
                index_backup_ref_name = Some(idx_ref);
            }

            Ok(WorktreeDurableBackup {
                head: cur_head,
                snapshot_commit,
                index_tree: index_commit,
                backup_ref_name,
                index_backup_ref_name,
                code_tree_hash: observed.map(|o| o.snapshot.fingerprint),
            })
        },
    )
    .await
}

/// Reads current worktree fingerprint & staged index tree OID for stale-undo validation.
pub async fn inspect_worktree_state_fingerprint(
    project_root: &Path,
    task_id: &str,
    opts: InspectWorktreeStateFingerprintOptions,
) -> MangosteenResult<WorktreeStateFingerprint> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(WorktreeStateFingerprint {
            head: None,
            code_tree_hash: None,
            index_tree_oid: None,
        });
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Ok(WorktreeStateFingerprint {
            head: None,
            code_tree_hash: None,
            index_tree_oid: None,
        });
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Ok(WorktreeStateFingerprint {
            head: None,
            code_tree_hash: None,
            index_tree_oid: None,
        });
    }
    let wt = canonical_root(Path::new(wt_path))?;
    let wt_lock = wt.clone();
    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Read,
        lock_owner("worktree:inspect-fp", Some(task_id)),
        opts.parent_lease_id.as_deref(),
        |_lease| async move {
            let snap = observe_git_snapshot(
                &wt,
                SnapshotOptions {
                    bypass_coalesce: true,
                },
            )
            .await
            .ok()
            .flatten();
            let index_tree_oid = exec_git_default(&wt, &["write-tree"])
                .await
                .ok()
                .filter(|r| r.code == 0)
                .map(|r| r.stdout_lossy().trim().to_string())
                .filter(|s| !s.is_empty());
            Ok(WorktreeStateFingerprint {
                head: snap
                    .as_ref()
                    .map(|s| s.head.clone())
                    .filter(|h| !h.is_empty()),
                code_tree_hash: snap.map(|s| s.fingerprint),
                index_tree_oid,
            })
        },
    )
    .await
}

/// Restores a task worktree to a saved checkpoint commit (and optional baseHead + separate staged indexTree).
/// Preserves excluded paths (.mangosteen, .omp/mangosteen, node_modules) identically to snapshot capture.
pub async fn restore_task_worktree_to_checkpoint(
    project_root: &Path,
    task_id: &str,
    opts: RestoreTaskWorktreeToCheckpointOptions,
) -> MangosteenResult<RestoredWorktreeCheckpoint> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持 Worktree 回退操作",
        ));
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    }
    if !is_hex_sha(&opts.git_commit) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的检查点 Commit SHA",
        ));
    }
    let wt = canonical_root(Path::new(wt_path))?;
    let base_clone = base.clone();
    let tid = task_id.to_string();
    let wt_state = state.worktree.clone();
    let parent_lease = opts.parent_lease_id.clone();
    let wt_lock = wt.clone();

    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Write,
        lock_owner("worktree:rewind", Some(task_id)),
        parent_lease.as_deref(),
        |_lease| async move {
            let commit_spec = format!("{}^{{commit}}", opts.git_commit);
            let verify_ok = matches!(
                exec_git_default(&wt, &["cat-file", "-e", &commit_spec]).await,
                Ok(r) if r.code == 0
            );
            if !verify_ok {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    "目标检查点对应的 Git 快照已不存在，无法恢复代码",
                ));
            }

            let env = resolve_git_commit_env_async(&wt).await;
            let run_checked = |args: Vec<String>| {
                let wt_ref = wt.clone();
                let env_ref = env.clone();
                async move {
                    let str_args: Vec<&str> = args.iter().map(String::as_str).collect();
                    let res = exec_git(&wt_ref, &str_args, 30_000, None, Some(&env_ref))
                        .await
                        .map_err(|e| {
                            MangosteenError::new(
                                MangosteenErrorCode::ExecutionFailed,
                                format!("恢复检查点失败: {e}"),
                            )
                        })?;
                    if res.code != 0 {
                        let detail = format_exec_error(&res.stderr_lossy(), &res.stdout_lossy());
                        let msg = if detail.is_empty() {
                            format!(
                                "git {} exited {}",
                                str_args.first().copied().unwrap_or(""),
                                res.code
                            )
                        } else {
                            detail
                        };
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("恢复检查点失败: {msg}"),
                        ));
                    }
                    Ok(())
                }
            };

            run_checked(vec![
                "reset".into(),
                "--hard".into(),
                opts.git_commit.clone(),
            ])
            .await?;
            run_checked(vec![
                "clean".into(),
                "-fd".into(),
                "-e".into(),
                ".mangosteen".into(),
                "-e".into(),
                ".omp/mangosteen".into(),
                "-e".into(),
                "node_modules".into(),
            ])
            .await?;

            if let Some(ref bh) = opts.base_head
                && bh != &opts.git_commit
                && is_hex_sha(bh)
            {
                let base_spec = format!("{bh}^{{commit}}");
                if matches!(
                    exec_git_default(&wt, &["cat-file", "-e", &base_spec]).await,
                    Ok(r) if r.code == 0
                ) {
                    run_checked(vec!["reset".into(), "--mixed".into(), bh.clone()]).await?;
                }
            }

            if let Some(ref idx) = opts.index_tree
                && is_hex_sha(idx)
            {
                let tree_spec = format!("{idx}^{{tree}}");
                if matches!(
                    exec_git_default(&wt, &["cat-file", "-e", &tree_spec]).await,
                    Ok(r) if r.code == 0
                ) {
                    run_checked(vec!["read-tree".into(), tree_spec]).await?;
                }
            }

            let head = rev_parse_commit(&wt, "HEAD")
                .await
                .unwrap_or_else(|| opts.git_commit.clone());
            let mut effective_wt = wt_state;
            if let Some(wbh) = opts.worktree_base_head {
                effective_wt.base_head = wbh;
            }
            let comp_base = task_comparison_base_async(&wt, &effective_wt).await;
            let numstat = parse_git_numstat_async(&wt, comp_base.as_deref()).await;
            let post_snap = observe_git_snapshot(&wt, SnapshotOptions::default())
                .await
                .ok()
                .flatten();
            let index_tree_oid = exec_git_default(&wt, &["write-tree"])
                .await
                .ok()
                .filter(|r| r.code == 0)
                .map(|r| r.stdout_lossy().trim().to_string())
                .filter(|s| !s.is_empty());
            update_task_index_diff_stats(
                &base_clone,
                &tid,
                numstat.diff_stats,
                UpdateIndexDiffStatsOptions::default(),
            )
            .await?;

            Ok(RestoredWorktreeCheckpoint {
                head,
                diff_stats: numstat.diff_stats,
                code_tree_hash: post_snap.map(|s| s.fingerprint),
                index_tree_oid,
            })
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// Cleanup, Idle Recycling, Cascade Fast-Forward, Sync & Snapshot Application
// ---------------------------------------------------------------------------

/// Safely removes a task's physical worktree directory (and optionally its local branch).
/// Refuses to delete dirty or unmerged work unless `force: true`.
/// User-owned attached branches (`is_task_owned_ephemeral_branch(wt) == false`) are NEVER deleted
/// unless `allow_delete_unowned_branch: true` is explicitly passed by an intentional user action.
pub async fn cleanup_task_worktree(
    project_root: &Path,
    task_id: &str,
    opts: CleanupTaskWorktreeOptions,
) -> MangosteenResult<CleanupTaskWorktreeResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(CleanupTaskWorktreeResult {
            cleaned: false,
            had_unsaved_work: false,
            content_already_landed: None,
            reason: Some("no_worktree".to_string()),
        });
    }
    let state = read_task_state(&base, task_id)?;
    let wt = state.worktree.clone();
    let is_owned_ephemeral = is_task_owned_ephemeral_branch(&wt);
    let will_delete_branch = opts.delete_branch
        && wt.branch.as_deref().is_some_and(|b| !b.is_empty())
        && (is_owned_ephemeral || opts.allow_delete_unowned_branch);

    if wt.path.is_none() && !will_delete_branch {
        return Ok(CleanupTaskWorktreeResult {
            cleaned: false,
            had_unsaved_work: false,
            content_already_landed: None,
            reason: Some("no_worktree".to_string()),
        });
    }

    struct AtRiskEval {
        blocked: bool,
        has_at_risk_work: bool,
        content_already_landed: bool,
    }

    let evaluate_at_risk =
        |base_dir: PathBuf, tid: String, wt_ref: TaskWorktreeState, force: bool| async move {
            let inspection = inspect_task_worktree(
                &base_dir,
                &tid,
                InspectTaskWorktreeOptions {
                    sync_index: false,
                    fresh: true,
                },
            )
            .await?;
            let mut content_already_landed = false;
            let has_at_risk_work = if is_owned_ephemeral || will_delete_branch {
                inspection.has_unsaved_work
            } else {
                inspection.dirty
            };
            if has_at_risk_work && !force {
                if !inspection.dirty
                    && let (Some(branch), Some(base_branch)) =
                        (wt_ref.branch.as_deref(), wt_ref.base_branch.as_deref())
                {
                    content_already_landed =
                        is_branch_content_landed(&base_dir, base_branch, branch).await;
                }
                if !content_already_landed {
                    return Ok(AtRiskEval {
                        blocked: true,
                        has_at_risk_work: true,
                        content_already_landed: false,
                    });
                }
            }
            Ok(AtRiskEval {
                blocked: false,
                has_at_risk_work,
                content_already_landed,
            })
        };

    if opts.dry_run {
        let pre =
            evaluate_at_risk(base.clone(), task_id.to_string(), wt.clone(), opts.force).await?;
        if pre.blocked {
            return Ok(CleanupTaskWorktreeResult {
                cleaned: false,
                had_unsaved_work: true,
                content_already_landed: Some(false),
                reason: Some("unsaved_work".to_string()),
            });
        }
        return Ok(CleanupTaskWorktreeResult {
            cleaned: false,
            had_unsaved_work: false,
            content_already_landed: Some(pre.content_already_landed),
            reason: Some("dry_run_clean".to_string()),
        });
    }

    let wt_canonical = wt
        .path
        .as_deref()
        .filter(|p| Path::new(p).exists())
        .and_then(|p| canonical_root(Path::new(p)).ok());

    let run_removal_locked = |base_dir: PathBuf,
                              tid: String,
                              wt_ref: TaskWorktreeState,
                              wt_canon: Option<PathBuf>,
                              opts_ref: CleanupTaskWorktreeOptions| async move {
        let checked = evaluate_at_risk(
            base_dir.clone(),
            tid.clone(),
            wt_ref.clone(),
            opts_ref.force,
        )
        .await?;
        if checked.blocked {
            return Ok(CleanupTaskWorktreeResult {
                cleaned: false,
                had_unsaved_work: true,
                content_already_landed: Some(false),
                reason: Some("unsaved_work".to_string()),
            });
        }

        let base_parent_lease = if wt_canon.as_deref() == Some(base_dir.as_path()) {
            opts_ref.parent_lease_id.as_deref()
        } else {
            None
        };
        let base_inner = base_dir.clone();
        let tid_inner = tid.clone();
        let wt_inner = wt_ref.clone();
        with_code_root_lock(
            &base_dir,
            CodeRootLockMode::Write,
            lock_owner("worktree:cleanup", Some(&tid)),
            base_parent_lease,
            |_base_lease| async move {
                if let Some(ref wt_p) = wt_inner.path
                    && Path::new(wt_p).exists()
                {
                    let rm_ok = matches!(
                        exec_git(
                            &base_inner,
                            &["worktree", "remove", "--force", wt_p],
                            30_000,
                            None,
                            None,
                        )
                        .await,
                        Ok(r) if r.code == 0
                    );
                    if !rm_ok {
                        let _ = fs::remove_dir_all(wt_p);
                        let _ =
                            exec_git(&base_inner, &["worktree", "prune"], 15_000, None, None).await;
                    }
                }
                if will_delete_branch && let Some(ref br) = wt_inner.branch {
                    let _ = exec_git(&base_inner, &["branch", "-D", br], 15_000, None, None).await;
                }
                if !opts_ref.mark_recycled {
                    delete_ephemeral_task_snapshot_refs(&base_inner, &tid_inner);
                }
                Ok(())
            },
        )
        .await?;

        Ok(CleanupTaskWorktreeResult {
            cleaned: true,
            had_unsaved_work: if checked.content_already_landed {
                false
            } else {
                checked.has_at_risk_work
            },
            content_already_landed: checked.content_already_landed.then_some(true),
            reason: None,
        })
    };

    let removal = if let Some(ref wt_c) = wt_canonical
        && wt_c != &base
    {
        let base_c = base.clone();
        let tid_c = task_id.to_string();
        let wt_c_clone = wt_canonical.clone();
        let wt_state_c = wt.clone();
        let opts_c = opts.clone();
        let parent_lease = opts.parent_lease_id.clone();
        with_code_root_lock(
            wt_c,
            CodeRootLockMode::Write,
            lock_owner("worktree:cleanup", Some(task_id)),
            parent_lease.as_deref(),
            |_lease| run_removal_locked(base_c, tid_c, wt_state_c, wt_c_clone, opts_c),
        )
        .await?
    } else {
        run_removal_locked(
            base.clone(),
            task_id.to_string(),
            wt.clone(),
            wt_canonical.clone(),
            opts.clone(),
        )
        .await?
    };

    if !removal.cleaned {
        return Ok(removal);
    }

    let next_wt = TaskWorktreeState {
        path: None,
        branch: if will_delete_branch { None } else { wt.branch },
        recycled_at: if opts.mark_recycled {
            Some(now_millis_i64())
        } else {
            wt.recycled_at
        },
        ..wt
    };
    update_task_meta(
        &base,
        task_id,
        UpdateTaskMetaPatch {
            worktree: Some(full_worktree_patch(&next_wt)),
            ..Default::default()
        },
        UpdateTaskMetaOptions::default(),
    )
    .await?;
    let _ = update_task_index_diff_stats(
        &base,
        task_id,
        TaskDiffStats::default(),
        UpdateIndexDiffStatsOptions::default(),
    )
    .await;
    Ok(removal)
}

/// Level 3 automatic lifecycle: recycles idle zero-change worktrees older than `idleHours`
/// so pure Q&A / stale tasks never bloat disk. Active running task IDs are skipped.
pub async fn recycle_idle_clean_worktrees(
    project_root: &Path,
    opts: RecycleIdleCleanWorktreesOptions,
) -> MangosteenResult<Vec<String>> {
    let base = canonical_root(project_root)?;
    let Some(meta) = read_project_meta_or_null(&base)? else {
        return Ok(Vec::new());
    };
    if is_general_workspace_meta(Some(&meta)) {
        return Ok(Vec::new());
    }
    let idle_hours = opts.override_idle_hours.unwrap_or_else(|| {
        meta.worktree
            .as_ref()
            .and_then(|w| w.auto_cleanup_idle_hours)
            .unwrap_or(24) as f64
    });
    if idle_hours <= 0.0 {
        return Ok(Vec::new());
    }

    let now = opts.now.unwrap_or_else(now_millis_i64);
    let threshold_ms = (idle_hours * 3600.0 * 1000.0) as i64;
    let index = read_task_index(&base)?;
    let recycled = Arc::new(Mutex::new(Vec::<String>::new()));

    fn is_retryable_failed_review(state: &TaskState) -> bool {
        state
            .runs
            .iter()
            .rev()
            .find(|r| r.rewound != Some(true))
            .is_some_and(|latest| {
                latest.action == AgentAction::Review
                    && latest.status == RunStatus::Failed
                    && latest.review_input.is_some()
            })
    }

    for entry in index.tasks {
        if entry.worktree_path.is_none() {
            continue;
        }
        if opts
            .active_task_ids
            .as_ref()
            .is_some_and(|s| s.contains(&entry.id))
            || opts.is_task_active.as_ref().is_some_and(|f| f(&entry.id))
        {
            continue;
        }
        if now.saturating_sub(entry.updated_at) < threshold_ms {
            continue;
        }

        let base_c = base.clone();
        let tid = entry.id.clone();
        let active_ids = opts.active_task_ids.clone();
        let is_active_cb = opts.is_task_active.clone();
        let on_before = opts.on_before_recycle_task.clone();
        let recycled_c = Arc::clone(&recycled);

        let recycle_fut: BoxRecycleFuture = Box::pin(async move {
            if active_ids.as_ref().is_some_and(|s| s.contains(&tid))
                || is_active_cb.as_ref().is_some_and(|f| f(&tid))
            {
                return Ok(());
            }
            let state = read_task_state(&base_c, &tid)?;
            if state.messages.iter().any(|m| {
                m.delegation
                    .as_ref()
                    .is_some_and(|d| d.status == RunStatus::Running)
            }) || !state.queued_turns.is_empty()
                || is_retryable_failed_review(&state)
            {
                return Ok(());
            }
            if let Some(cb) = on_before.as_ref() {
                cb(&tid);
            }
            let res = cleanup_task_worktree(
                &base_c,
                &tid,
                CleanupTaskWorktreeOptions {
                    force: false,
                    delete_branch: true,
                    allow_delete_unowned_branch: false,
                    mark_recycled: true,
                    dry_run: false,
                    parent_lease_id: None,
                },
            )
            .await?;
            if res.cleaned {
                recycled_c
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(tid);
            }
            Ok(())
        });

        let _ = if let Some(ref lock_fn) = opts.with_task_lock {
            lock_fn(entry.id.clone(), recycle_fut).await
        } else {
            recycle_fut.await
        };
    }

    let out = recycled.lock().unwrap_or_else(|e| e.into_inner()).clone();
    Ok(out)
}

/// After merging a task into `targetBranch`, fast-forward clean sibling spawn worktrees that share
/// the exact same `baseBranch` and `baseRef` so parallel tasks on other branches are never polluted.
pub async fn cascade_fast_forward_clean_worktrees(
    project_root: &Path,
    opts: CascadeFastForwardOptions,
) -> MangosteenResult<Vec<CascadeSyncItemResult>> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) || !is_git_repo_dir(&base) {
        return Ok(Vec::new());
    }

    let target_branch = opts
        .target_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or(read_current_git_branch(&base).await.ok().flatten());

    let effective_target_ref = opts
        .target_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| target_branch.as_deref().map(|b| format!("refs/heads/{b}")));

    let mut target_head = opts
        .target_head
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    if target_head.is_none() {
        target_head = if let Some(ref tb) = target_branch {
            resolve_base_branch_tip_async(&base, Some(tb), effective_target_ref.as_deref()).await
        } else {
            None
        }
        .or(rev_parse_commit(&base, "HEAD").await);
    }
    let Some(target_head) = target_head else {
        return Ok(Vec::new());
    };

    let index = read_task_index(&base)?;
    let mut results = Vec::new();
    for entry in index.tasks {
        if entry.status != TaskStatus::Open
            || opts.exclude_task_id.as_deref() == Some(entry.id.as_str())
        {
            continue;
        }
        if !entry
            .worktree_path
            .as_deref()
            .is_some_and(|p| Path::new(p).exists())
        {
            continue;
        }
        if opts
            .active_task_ids
            .as_ref()
            .is_some_and(|s| s.contains(&entry.id))
        {
            continue;
        }

        let item_res: MangosteenResult<Option<CascadeSyncItemResult>> = async {
            let state = read_task_state(&base, &entry.id)?;
            if !is_task_owned_ephemeral_branch(&state.worktree) {
                return Ok(None);
            }
            if let (Some(tb), Some(sb)) = (
                target_branch.as_deref(),
                state.worktree.base_branch.as_deref(),
            ) && sb != tb
            {
                return Ok(None);
            }
            if let (Some(tr), Some(sr)) = (
                effective_target_ref.as_deref(),
                state.worktree.base_ref.as_deref(),
            ) && sr != tr
            {
                return Ok(None);
            }

            let inspection = inspect_task_worktree(
                &base,
                &entry.id,
                InspectTaskWorktreeOptions {
                    sync_index: false,
                    fresh: false,
                },
            )
            .await?;
            let Some(ref insp_head) = inspection.head else {
                return Ok(Some(CascadeSyncItemResult {
                    task_id: entry.id.clone(),
                    status: CascadeSyncStatus::UpToDate,
                    behind_count: 0,
                    error: None,
                }));
            };
            if insp_head == &target_head {
                return Ok(Some(CascadeSyncItemResult {
                    task_id: entry.id.clone(),
                    status: CascadeSyncStatus::UpToDate,
                    behind_count: 0,
                    error: None,
                }));
            }
            if inspection.has_unsaved_work {
                let behind = count_commits_between(&base, insp_head, &target_head)
                    .await
                    .unwrap_or(1);
                return Ok(Some(CascadeSyncItemResult {
                    task_id: entry.id.clone(),
                    status: CascadeSyncStatus::Drifted,
                    behind_count: behind,
                    error: None,
                }));
            }

            let code_root = PathBuf::from(&inspection.code_root);
            let base_c = base.clone();
            let th_c = target_head.clone();
            let cr_c = code_root.clone();
            let (synced_in_lock, drifted_behind) = with_code_root_lock(
                &code_root,
                CodeRootLockMode::Write,
                lock_owner("worktree:cascade", Some(&entry.id)),
                None,
                |_lease| async move {
                    let locked_snap = observe_git_snapshot(&cr_c, SnapshotOptions::default())
                        .await
                        .ok()
                        .flatten();
                    let locked_head = locked_snap
                        .as_ref()
                        .map(|s| s.head.clone())
                        .filter(|h| !h.is_empty());
                    let is_dirty = locked_snap.as_ref().is_some_and(|s| s.dirty);
                    let Some(locked_head) = locked_head else {
                        return Ok((false, 1u64));
                    };
                    if is_dirty {
                        let behind = count_commits_between(&base_c, &locked_head, &th_c)
                            .await
                            .unwrap_or(1);
                        return Ok((false, behind));
                    }
                    if locked_head == th_c {
                        return Ok((true, 0u64));
                    }
                    // Strictly verify targetHead is a fast-forward descendant of current worktree HEAD.
                    if !is_ancestor_commit(&cr_c, &locked_head, &th_c).await {
                        let behind = count_commits_between(&base_c, &locked_head, &th_c)
                            .await
                            .unwrap_or(1);
                        return Ok((false, behind));
                    }
                    let reset_env = resolve_git_commit_env_async(&cr_c).await;
                    let reset_res = exec_git(
                        &cr_c,
                        &["reset", "--hard", &th_c],
                        30_000,
                        None,
                        Some(&reset_env),
                    )
                    .await
                    .map_err(|e| {
                        MangosteenError::new(MangosteenErrorCode::ExecutionFailed, e.to_string())
                    })?;
                    if reset_res.code != 0 {
                        let detail = reset_res.stderr_lossy().trim().to_string();
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            if detail.is_empty() {
                                format!("git reset exited {}", reset_res.code)
                            } else {
                                detail
                            },
                        ));
                    }
                    Ok((true, 0u64))
                },
            )
            .await?;

            if !synced_in_lock {
                return Ok(Some(CascadeSyncItemResult {
                    task_id: entry.id.clone(),
                    status: CascadeSyncStatus::Drifted,
                    behind_count: drifted_behind.max(1),
                    error: None,
                }));
            }

            let next_wt = TaskWorktreeState {
                base_head: Some(target_head.clone()),
                ..state.worktree
            };
            update_task_meta(
                &base,
                &entry.id,
                UpdateTaskMetaPatch {
                    worktree: Some(full_worktree_patch(&next_wt)),
                    ..Default::default()
                },
                UpdateTaskMetaOptions::default(),
            )
            .await?;
            Ok(Some(CascadeSyncItemResult {
                task_id: entry.id.clone(),
                status: CascadeSyncStatus::Synced,
                behind_count: 0,
                error: None,
            }))
        }
        .await;

        match item_res {
            Ok(Some(item)) => results.push(item),
            Ok(None) => {}
            Err(err) => results.push(CascadeSyncItemResult {
                task_id: entry.id.clone(),
                status: CascadeSyncStatus::Error,
                behind_count: 0,
                error: Some(err.message),
            }),
        }
    }
    Ok(results)
}

/// Merges latest baseBranch tip into a task's worktree branch when requested by the user.
pub async fn sync_task_worktree_with_main(
    project_root: &Path,
    task_id: &str,
) -> MangosteenResult<SyncTaskWorktreeResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持基线同步操作",
        ));
    }
    let state = read_task_state(&base, task_id)?;
    let Some(ref wt_path) = state.worktree.path else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前任务没有活跃的 Worktree 沙箱",
        ));
    }
    let wt = canonical_root(Path::new(wt_path))?;
    let branch_mode = resolve_task_branch_mode(&state.worktree);
    let declared_base_branch = state
        .worktree
        .base_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let target_label = declared_base_branch
        .clone()
        .unwrap_or_else(|| "目标基线".to_string());
    let Some(main_head) = resolve_base_branch_tip_async(
        &base,
        declared_base_branch.as_deref(),
        state.worktree.base_ref.as_deref(),
    )
    .await
    else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            match declared_base_branch {
                Some(b) => format!("未找到任务声明的基线分支 {b}，无法同步"),
                None => "无法解析主仓库基线提交，无法同步".to_string(),
            },
        ));
    };

    let base_c = base.clone();
    let tid = task_id.to_string();
    let wt_state = state.worktree.clone();
    let wt_lock = wt.clone();
    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Write,
        lock_owner("worktree:sync", Some(task_id)),
        None,
        |lease| {
            let lease_id = lease.id.clone();
            async move {
                let inspection = inspect_task_worktree(
                    &base_c,
                    &tid,
                    InspectTaskWorktreeOptions {
                        sync_index: false,
                        fresh: false,
                    },
                )
                .await?;
                // Only ephemeral spawn branches with zero edits may fast-forward via reset --hard;
                // attached user branches MUST preserve their pre-task commit history via merge.
                if branch_mode == TaskBranchMode::Spawn && !inspection.has_unsaved_work {
                    let reset_res = exec_git(&wt, &["reset", "--hard", &main_head], 30_000, None, None)
                        .await
                        .map_err(|e| {
                            MangosteenError::new(
                                MangosteenErrorCode::ExecutionFailed,
                                format!("同步 {target_label} 失败：{e}"),
                            )
                        })?;
                    if reset_res.code != 0 {
                        let detail = reset_res.stderr_lossy().trim().to_string();
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!(
                                "同步 {target_label} 失败：{}",
                                if detail.is_empty() {
                                    format!("git reset exited {}", reset_res.code)
                                } else {
                                    detail
                                }
                            ),
                        ));
                    }
                    let next_wt = TaskWorktreeState {
                        base_head: Some(main_head.clone()),
                        ..wt_state
                    };
                    update_task_meta(
                        &base_c,
                        &tid,
                        UpdateTaskMetaPatch {
                            worktree: Some(full_worktree_patch(&next_wt)),
                            ..Default::default()
                        },
                        UpdateTaskMetaOptions::default(),
                    )
                    .await?;
                    return Ok(SyncTaskWorktreeResult {
                        synced: true,
                        conflict: false,
                        head: main_head,
                        message: format!("已快进同步到最新 {target_label}"),
                    });
                }

                if inspection.dirty {
                    // Pre-flight conflict check against an ephemeral working-tree snapshot BEFORE mutating HEAD.
                    let right_snapshot = capture_working_tree_tree_oid(
                        &wt,
                        "HEAD",
                        CaptureWorkingTreeOptions::default(),
                    )
                    .await
                    .unwrap_or_default();
                    if is_hex_sha(&right_snapshot)
                        && let Ok(pre_conflict) = inspect_merge_tree_conflict(
                            &wt,
                            MergeTreeConflictOptions {
                                base_ref: None,
                                left_ref: main_head.clone(),
                                right_ref: right_snapshot,
                            },
                        )
                        .await
                        && !pre_conflict.unavailable
                        && !pre_conflict.clean
                    {
                        let head = rev_parse_commit(&wt, "HEAD").await.unwrap_or_default();
                        let file_hint = if pre_conflict.conflict_files.is_empty() {
                            String::new()
                        } else {
                            let listed: Vec<&str> = pre_conflict
                                .conflict_files
                                .iter()
                                .take(6)
                                .map(String::as_str)
                                .collect();
                            let suffix = if pre_conflict.conflict_files.len() > 6 {
                                format!(" 等共 {} 个", pre_conflict.conflict_files.len())
                            } else {
                                String::new()
                            };
                            format!("（冲突文件：{}{}）", listed.join(", "), suffix)
                        };
                        return Ok(SyncTaskWorktreeResult {
                            synced: false,
                            conflict: true,
                            head,
                            message: format!(
                                "与 {target_label} 存在冲突{file_hint}，未改写当前分支，可在对话中让 Agent 协助解决"
                            ),
                        });
                    }
                    commit_task_wip_checkpoint(
                        &base_c,
                        &tid,
                        "pre-sync",
                        CommitTaskWipCheckpointOptions {
                            parent_lease_id: Some(lease_id),
                            throw_on_error: false,
                        },
                    )
                    .await?;
                }

                let short_main = &main_head[..main_head.len().min(8)];
                let label_or_short = declared_base_branch
                    .as_deref()
                    .unwrap_or(short_main);
                let sync_merge_msg =
                    format!("sync({tid}): merge {label_or_short} ({short_main})");
                let merge_env = resolve_git_commit_env_async(&wt).await;
                let merge_res = exec_git(
                    &wt,
                    &["merge", "--no-edit", "-m", &sync_merge_msg, &main_head],
                    60_000,
                    None,
                    Some(&merge_env),
                )
                .await
                .map_err(|e| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        format!("同步 {target_label} 失败：{e}"),
                    )
                })?;

                if merge_res.code != 0 {
                    let stderr_text =
                        format!("{}\n{}", merge_res.stderr_lossy(), merge_res.stdout_lossy());
                    let lower = stderr_text.to_ascii_lowercase();
                    let mut is_conflict =
                        lower.contains("conflict") || lower.contains("automatic merge failed");
                    if !is_conflict
                        && let Ok(unmerged_res) =
                            exec_git_default(&wt, &["diff", "--name-only", "--diff-filter=U"]).await
                        && unmerged_res.code == 0
                        && !unmerged_res.stdout_lossy().trim().is_empty()
                    {
                        is_conflict = true;
                    }
                    let _ = exec_git_default(&wt, &["merge", "--abort"]).await;
                    if is_conflict {
                        let head = rev_parse_commit(&wt, "HEAD").await.unwrap_or_default();
                        return Ok(SyncTaskWorktreeResult {
                            synced: false,
                            conflict: true,
                            head,
                            message: format!(
                                "与 {target_label} 存在冲突，已自动中止合并，可在对话中让 Agent 协助解决"
                            ),
                        });
                    }
                    let collapsed: String = stderr_text
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(240)
                        .collect();
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        if collapsed.is_empty() {
                            format!("同步 {target_label} 失败")
                        } else {
                            format!("同步 {target_label} 失败：{collapsed}")
                        },
                    ));
                }

                let head = rev_parse_commit(&wt, "HEAD")
                    .await
                    .unwrap_or_else(|| main_head.clone());
                let latest_state = read_task_state(&base_c, &tid)?;
                if branch_mode == TaskBranchMode::Spawn {
                    let next_wt = TaskWorktreeState {
                        base_head: Some(main_head),
                        ..latest_state.worktree
                    };
                    update_task_meta(
                        &base_c,
                        &tid,
                        UpdateTaskMetaPatch {
                            worktree: Some(full_worktree_patch(&next_wt)),
                            ..Default::default()
                        },
                        UpdateTaskMetaOptions::default(),
                    )
                    .await?;
                } else if !inspection.has_unsaved_work {
                    let next_wt = TaskWorktreeState {
                        base_head: Some(head.clone()),
                        ..latest_state.worktree
                    };
                    update_task_meta(
                        &base_c,
                        &tid,
                        UpdateTaskMetaPatch {
                            worktree: Some(full_worktree_patch(&next_wt)),
                            ..Default::default()
                        },
                        UpdateTaskMetaOptions::default(),
                    )
                    .await?;
                }
                Ok(SyncTaskWorktreeResult {
                    synced: true,
                    conflict: false,
                    head,
                    message: format!("已将最新 {target_label} 变更合入当前沙箱"),
                })
            }
        },
    )
    .await
}

/// Applies a captured Git snapshot tree/commit OID into a newly provisioned worktree
/// as unstaged working-tree edits (`read-tree --reset -u` + `reset --mixed HEAD`),
/// leaving the source worktree completely untouched and preserving binary files safely.
pub async fn apply_snapshot_tree_to_worktree(
    new_wt_path: &Path,
    snapshot_tree_oid: &str,
    task_id: Option<&str>,
) -> MangosteenResult<()> {
    let oid = snapshot_tree_oid.trim();
    if oid.is_empty() || !is_hex_sha(oid) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的工作区快照 Tree OID",
        ));
    }
    if !new_wt_path.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "目标 Worktree 目录不存在或不是有效的 Git 工作区",
        ));
    }
    let wt = canonical_root(new_wt_path)?;
    if !is_git_repo_dir_async(&wt).await {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "目标 Worktree 目录不存在或不是有效的 Git 工作区",
        ));
    }
    let oid_owned = oid.to_string();
    let wt_lock = wt.clone();
    with_code_root_lock(
        &wt_lock,
        CodeRootLockMode::Write,
        lock_owner("worktree:apply_snapshot", task_id),
        None,
        |_lease| async move {
            let tree_spec = format!("{oid_owned}^{{tree}}");
            let verify_ok = matches!(
                exec_git_default(&wt, &["cat-file", "-e", &tree_spec]).await,
                Ok(r) if r.code == 0
            );
            if !verify_ok {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    "工作区快照对象不存在，无法应用未提交改动",
                ));
            }
            let env = resolve_git_commit_env_async(&wt).await;
            let read_tree_res = exec_git(
                &wt,
                &["read-tree", "--reset", "-u", &oid_owned],
                60_000,
                None,
                Some(&env),
            )
            .await
            .map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("应用未提交改动到新 Worktree 失败: {e}"),
                )
            })?;
            if read_tree_res.code != 0 {
                let raw =
                    format_exec_error(&read_tree_res.stderr_lossy(), &read_tree_res.stdout_lossy());
                let detail = if raw.is_empty() {
                    format!("git read-tree exited {}", read_tree_res.code)
                } else {
                    raw
                };
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "应用未提交改动到新 Worktree 失败: {}",
                        sanitize_output(&detail, 400).text
                    ),
                ));
            }
            let reset_res = exec_git(&wt, &["reset", "--mixed", "HEAD"], 30_000, None, Some(&env))
                .await
                .map_err(|e| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        format!("重置新 Worktree 暂存区失败: {e}"),
                    )
                })?;
            if reset_res.code != 0 {
                let raw = format_exec_error(&reset_res.stderr_lossy(), &reset_res.stdout_lossy());
                let detail = if raw.is_empty() {
                    format!("git reset exited {}", reset_res.code)
                } else {
                    raw
                };
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "重置新 Worktree 暂存区失败: {}",
                        sanitize_output(&detail, 400).text
                    ),
                ));
            }
            Ok(())
        },
    )
    .await
}
