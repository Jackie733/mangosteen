//! Task checkpoint capture, rewind preview/execution, durable backup persistence,
//! selective provider session preservation, and one-click undo rewind.
//!
//! Mirrors `src/core/task_rewind.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_git::{
    exec_git_default, is_ancestor_commit, resolve_snapshot_parent_head, rev_parse_commit,
};
use mgs_protocol::{
    AgentRunRecord, MangosteenError, MangosteenErrorCode, MangosteenResult, ProviderSessionCursor,
    ReviewEvidenceCoverage, RunStatus, SlashCommandKind, TaskBranchMode, TaskDiffStats,
    TaskMessage, TaskMessageCheckpoint, TaskMessageRole, TaskState, TaskStatus,
};
pub use mgs_protocol::{
    CheckpointKind, TASK_REWIND_MODES, TaskRewindAffectedFile, TaskRewindMode, TaskRewindPreview,
    TaskRewindResult,
};
use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::code_lock::{CodeRootLockMode, CodeRootLockOwner, with_code_root_lock};
use crate::fs::{
    AtomicWriteOptions, atomic_write_json, canonical_root, list_dir_safe, read_json_strict,
    resolve_safe_path,
};
use crate::general_workspace::is_general_workspace;
use crate::review_evidence::select_review;
use crate::task_store::{
    PlanMarkdownPatch, TaskMutationOutput, compute_task_plan_sha256, mutate_task, read_task_index,
    read_task_plan_markdown, read_task_plan_snapshot, read_task_state, save_task_plan_snapshot,
    task_rewind_backups_dir,
};
use crate::task_worktree::{
    CaptureTaskWorktreeCheckpointOptions, CaptureWorktreeDurableBackupOptions,
    CapturedWorktreeCheckpoint, InspectWorktreeStateFingerprintOptions,
    RestoreTaskWorktreeToCheckpointOptions, capture_task_worktree_checkpoint,
    capture_worktree_durable_backup, delete_worktree_snapshot_ref,
    inspect_worktree_state_fingerprint, preview_task_worktree_diff_against_commit,
    prune_task_checkpoint_refs, resolve_base_branch_tip_async, resolve_task_branch_mode,
    restore_task_worktree_to_checkpoint, task_comparison_base_async,
};
use crate::validate::{TOKEN_ID_RE, assert_task_id};

const MAX_REWIND_BACKUPS: usize = 5;

// ---------------------------------------------------------------------------
// Public Input / Result Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewindTaskToMessageInput {
    pub message_id: String,
    pub mode: TaskRewindMode,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UndoTaskRewindResult {
    pub state: TaskState,
    pub diff_stats: TaskDiffStats,
    pub restored_code: bool,
    pub restored_plan: bool,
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

fn random_hex_5_bytes() -> String {
    let u = Uuid::new_v4();
    hex::encode(&u.as_bytes()[..5])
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

fn is_full_hex_sha(value: &str) -> bool {
    let len = value.len();
    (40..=64).contains(&len) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn lock_owner(kind: &str, task_id: &str) -> CodeRootLockOwner {
    CodeRootLockOwner {
        kind: kind.to_string(),
        task_id: Some(task_id.to_string()),
        run_id: None,
    }
}

/// Deserializes an optional nullable JSON field (`undefined` -> `None`, `null` -> `Some(None)`,
/// `"val"` -> `Some(Some("val"))`) so stale-undo validation can fail closed when a backup field
/// is absent (`undefined`) while still matching explicit `null` values.
fn deserialize_double_option<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedRewindBackup {
    backup_id: String,
    created_at: i64,
    target_message_id: String,
    mode: TaskRewindMode,
    restored_code: bool,
    restored_plan: bool,
    previous_state: TaskState,
    previous_plan_hash: Option<String>,
    previous_git_head: Option<String>,
    previous_git_snapshot: Option<String>,
    previous_index_tree: Option<String>,
    backup_ref_name: Option<String>,
    index_backup_ref_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    post_rewind_revision: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    post_rewind_code_tree_hash: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    post_rewind_index_tree_oid: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    post_rewind_plan_hash: Option<Option<String>>,
}

/// Only treats a failed run as pre-dispatch when the driver explicitly confirmed
/// `handshake_failed: Some(true)` (before dispatching prompt/turn to the remote session),
/// never guessing from error message strings that can also occur after dispatch.
fn is_pre_dispatch_failure_run(run: &AgentRunRecord) -> bool {
    run.handshake_failed == Some(true)
        && run.status == RunStatus::Failed
        && run.code_changed != Some(true)
        && run.usage.is_none()
        && run.turns_count.is_none()
        && run.tool_calls_count.is_none()
        && run.ttft_ms.is_none()
}

fn runtime_bucket_key_for_run_or_cursor(harness: &str, model: &str) -> String {
    static PROVIDER_RE: OnceLock<Regex> = OnceLock::new();
    if harness == "acp"
        && let Some((agent_id, bare)) = model.split_once('/')
        && !agent_id.is_empty()
    {
        if let Some((provider_raw, _)) = bare.split_once('/')
            && !provider_raw.is_empty()
        {
            let provider = provider_raw.to_ascii_lowercase();
            let re =
                PROVIDER_RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,31}$").unwrap());
            if re.is_match(&provider) {
                return format!("acp::{agent_id}::{provider}");
            }
        }
        return format!("acp::{agent_id}");
    }
    harness.to_string()
}

fn run_touches_provider_cursor(run: &AgentRunRecord, cursor: &ProviderSessionCursor) -> bool {
    if cursor.last_synced_run_id.as_deref() == Some(run.id.as_str())
        || run.id == cursor.last_dispatch_id
    {
        return true;
    }
    if let Some(ref native_id) = run.native_session_id
        && native_id == &cursor.session_id
    {
        return true;
    }
    runtime_bucket_key_for_run_or_cursor(&run.harness, &run.model)
        == runtime_bucket_key_for_run_or_cursor(&cursor.harness, &cursor.model)
}

/// Selectively preserves healthy native session cursors whose state strictly predates
/// the rewound message and whose remote session was never mutated during the truncated
/// suffix (e.g. rewinding a user message whose only attempt failed before prompt dispatch),
/// provided the post-rewind worktree codeTreeHash has not diverged from the cursor's hash.
fn resolve_preserved_provider_sessions(
    provider_sessions: &BTreeMap<String, ProviderSessionCursor>,
    kept_message_ids: &HashSet<String>,
    removed_messages: &[TaskMessage],
    rewound_runs: &[AgentRunRecord],
    post_code_tree_hash: Option<&str>,
) -> BTreeMap<String, ProviderSessionCursor> {
    if removed_messages.iter().any(|m| {
        m.role == TaskMessageRole::User && m.slash_command == Some(SlashCommandKind::Compact)
    }) {
        return BTreeMap::new();
    }
    let mut preserved = BTreeMap::new();
    for (bucket_key, cursor) in provider_sessions {
        if !cursor.healthy || cursor.session_id.is_empty() {
            continue;
        }
        let Some(ref last_synced_msg) = cursor.last_synced_message_id else {
            continue;
        };
        if !kept_message_ids.contains(last_synced_msg) {
            continue;
        }
        if let Some(ref cursor_hash) = cursor.last_synced_code_tree_hash
            && !cursor_hash.is_empty()
            && post_code_tree_hash != Some(cursor_hash.as_str())
        {
            continue;
        }
        let touched_by_mutating_run = rewound_runs.iter().any(|run| {
            run_touches_provider_cursor(run, cursor) && !is_pre_dispatch_failure_run(run)
        });
        if touched_by_mutating_run {
            continue;
        }
        preserved.insert(bucket_key.clone(), cursor.clone());
    }
    preserved
}

#[derive(Debug, Clone)]
struct ResolvedCodeCheckpoint {
    git_commit: Option<String>,
    base_head: Option<String>,
    /// `None` => legacy checkpoint (no recorded `worktreeBaseHead`);
    /// `Some(v)` => explicitly recorded `worktreeBaseHead`.
    worktree_base_head: Option<Option<String>>,
    index_tree: Option<String>,
    kind: CheckpointKind,
}

impl ResolvedCodeCheckpoint {
    fn none() -> Self {
        Self {
            git_commit: None,
            base_head: None,
            worktree_base_head: None,
            index_tree: None,
            kind: CheckpointKind::None,
        }
    }
}

fn resolve_target_code_checkpoint(
    base: &Path,
    state: &TaskState,
    target_idx: usize,
) -> ResolvedCodeCheckpoint {
    let target_msg = &state.messages[target_idx];
    if is_general_workspace(base) || !state.worktree.enabled || state.worktree.path.is_none() {
        return ResolvedCodeCheckpoint::none();
    }

    // If the message explicitly recorded a checkpoint object, trust it directly (even if gitCommit is null)
    // rather than mis-inferring an older unrelated commit.
    if let Some(ref cp) = target_msg.checkpoint {
        if let Some(ref git_commit) = cp.git_commit
            && !git_commit.is_empty()
        {
            return ResolvedCodeCheckpoint {
                git_commit: Some(git_commit.clone()),
                base_head: Some(cp.base_head.clone().unwrap_or_else(|| git_commit.clone())),
                worktree_base_head: cp.worktree_base_head.clone().map(Some),
                index_tree: cp.index_tree.clone(),
                kind: CheckpointKind::Exact,
            };
        }
        return ResolvedCodeCheckpoint::none();
    }

    // Fallback for legacy messages created before pre-turn checkpoints existed:
    // 1) Look for the latest non-rewound run with a WIP commit that ended before this message.
    let runs_by_id: HashMap<&str, &AgentRunRecord> =
        state.runs.iter().map(|r| (r.id.as_str(), r)).collect();
    for prev in state.messages[..target_idx].iter().rev() {
        if let Some(ref run_id) = prev.run_id
            && let Some(run) = runs_by_id.get(run_id.as_str())
            && run.rewound != Some(true)
            && let Some(ref wip) = run.wip_commit_hash
            && !wip.is_empty()
        {
            return ResolvedCodeCheckpoint {
                git_commit: Some(wip.clone()),
                base_head: Some(wip.clone()),
                worktree_base_head: None,
                index_tree: None,
                kind: CheckpointKind::Inferred,
            };
        }
    }

    let mut prior_wip_runs: Vec<&AgentRunRecord> = state
        .runs
        .iter()
        .filter(|r| {
            r.rewound != Some(true)
                && r.wip_commit_hash.as_deref().is_some_and(|w| !w.is_empty())
                && r.ended_at.is_some_and(|ended| ended <= target_msg.at)
        })
        .collect();
    prior_wip_runs.sort_by_key(|a| std::cmp::Reverse(a.ended_at.unwrap_or(0)));
    if let Some(wip) = prior_wip_runs
        .first()
        .and_then(|r| r.wip_commit_hash.clone())
    {
        return ResolvedCodeCheckpoint {
            git_commit: Some(wip.clone()),
            base_head: Some(wip),
            worktree_base_head: None,
            index_tree: None,
            kind: CheckpointKind::Inferred,
        };
    }

    // 2) If no prior code-changing run exists before this message, `state.worktree.baseHead` is ONLY
    //    a valid pre-turn fallback when no delivery has occurred at/after `targetMsg.at`.
    let had_prior_code_change = state.runs.iter().any(|r| {
        r.rewound != Some(true) && r.code_changed == Some(true) && r.started_at < target_msg.at
    });
    let delivery_at_or_after_target = state.delivery.as_ref().is_some_and(|d| {
        d.delivered_at >= target_msg.at
            || (d.commit_hash.is_some() && d.commit_hash == state.worktree.base_head)
    });
    if !had_prior_code_change
        && !delivery_at_or_after_target
        && let Some(ref base_head) = state.worktree.base_head
        && !base_head.is_empty()
    {
        return ResolvedCodeCheckpoint {
            git_commit: Some(base_head.clone()),
            base_head: Some(base_head.clone()),
            worktree_base_head: None,
            index_tree: None,
            kind: CheckpointKind::Inferred,
        };
    }

    ResolvedCodeCheckpoint::none()
}

async fn normalize_inferred_checkpoint_base_head(
    state: &TaskState,
    resolved: ResolvedCodeCheckpoint,
) -> ResolvedCodeCheckpoint {
    if resolved.kind != CheckpointKind::Inferred
        || resolved.git_commit.is_none()
        || resolved.base_head != resolved.git_commit
    {
        return resolved;
    }
    let Some(ref wt_path) = state.worktree.path else {
        return resolved;
    };
    if !Path::new(wt_path).exists() {
        return resolved;
    }
    let Ok(wt) = canonical_root(Path::new(wt_path)) else {
        return resolved;
    };
    let git_commit = resolved.git_commit.as_deref().unwrap();
    if let Ok(Some(real_head)) = resolve_snapshot_parent_head(&wt, git_commit).await
        && resolved.base_head.as_deref() != Some(real_head.as_str())
    {
        return ResolvedCodeCheckpoint {
            base_head: Some(real_head),
            ..resolved
        };
    }
    resolved
}

enum EffectiveBaseHeadCheck {
    Ok(Option<Option<String>>),
    Err(String),
}

async fn resolve_effective_worktree_base_head_for_rewind(
    state: &TaskState,
    target_idx: usize,
    resolved_git: &ResolvedCodeCheckpoint,
) -> EffectiveBaseHeadCheck {
    let Some(ref git_commit) = resolved_git.git_commit else {
        return EffectiveBaseHeadCheck::Ok(None);
    };
    let Some(ref wt_path) = state.worktree.path else {
        return EffectiveBaseHeadCheck::Ok(None);
    };
    if !state.worktree.enabled || !Path::new(wt_path).exists() {
        return EffectiveBaseHeadCheck::Ok(None);
    }
    let Ok(wt) = canonical_root(Path::new(wt_path)) else {
        return EffectiveBaseHeadCheck::Ok(None);
    };
    let target_head = resolved_git
        .base_head
        .as_deref()
        .unwrap_or(git_commit.as_str());
    let target_msg = state.messages.get(target_idx);

    if let Some(ref recorded_opt) = resolved_git.worktree_base_head {
        let Some(recorded) = recorded_opt.as_deref() else {
            return EffectiveBaseHeadCheck::Ok(Some(None));
        };
        if is_ancestor_commit(&wt, recorded, target_head).await {
            return EffectiveBaseHeadCheck::Ok(Some(Some(recorded.to_string())));
        }
        return EffectiveBaseHeadCheck::Err(
            "该检查点记录的历史基线在当前仓库中不可达或与目标提交不兼容，无法安全回退代码；可选择「仅回退对话」"
                .to_string(),
        );
    }

    // Legacy checkpoint saved before `worktreeBaseHead` was persisted.
    let Some(current_base) = state
        .worktree
        .base_head
        .as_deref()
        .filter(|s| !s.is_empty())
    else {
        return EffectiveBaseHeadCheck::Ok(None);
    };

    if resolved_git.kind == CheckpointKind::Inferred
        && target_head == current_base
        && let Some(tmsg) = target_msg
    {
        let delivery_conflict = state.delivery.as_ref().is_some_and(|d| {
            d.delivered_at >= tmsg.at || d.commit_hash.as_deref() == Some(current_base)
        });
        if delivery_conflict {
            return EffectiveBaseHeadCheck::Err(
                "该旧消息缺少独立代码检查点且当前交付基线晚于该消息，无法安全回退代码；可选择「仅回退对话」"
                    .to_string(),
            );
        }
        for run in state.runs.iter().filter(|r| {
            r.rewound != Some(true)
                && r.wip_commit_hash.as_deref().is_some_and(|w| !w.is_empty())
                && r.started_at >= tmsg.at
        }) {
            let wip_ref = run.wip_commit_hash.as_deref().unwrap();
            if let Some(wip_oid) = rev_parse_commit(&wt, wip_ref).await
                && !is_ancestor_commit(&wt, current_base, &wip_oid).await
            {
                return EffectiveBaseHeadCheck::Err(
                    "该旧消息缺少独立代码检查点且任务基线已在后续操作中推进，无法安全回退代码；可选择「仅回退对话」"
                        .to_string(),
                );
            }
        }
    }

    if is_ancestor_commit(&wt, current_base, target_head).await {
        return EffectiveBaseHeadCheck::Ok(None);
    }

    // Current worktree baseline moved ahead of this legacy checkpoint (e.g. via staged delivery or upstream sync).
    // For ephemeral `spawn` branches, `merge-base(targetHead, baseRef|baseBranch)` safely recovers the fork/sync floor.
    if resolve_task_branch_mode(&state.worktree) == TaskBranchMode::Spawn {
        let base_candidates: Vec<&str> = [
            state.worktree.base_ref.as_deref(),
            state.worktree.base_branch.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
        for git_ref in base_candidates {
            if let Ok(mb_res) = exec_git_default(&wt, &["merge-base", target_head, git_ref]).await
                && mb_res.code == 0
            {
                let mb = mb_res.stdout_lossy().trim().to_string();
                if is_full_hex_sha(&mb) && is_ancestor_commit(&wt, &mb, target_head).await {
                    return EffectiveBaseHeadCheck::Ok(Some(Some(mb)));
                }
            }
        }
    }

    EffectiveBaseHeadCheck::Err(
        "该旧检查点未记录历史交付基线，且当前任务基线已推进（例如已完成阶段提交或基线同步），无法安全回退代码；可选择「仅回退对话」"
            .to_string(),
    )
}

fn summarize_message_snippet(text: &str, max_len: usize) -> String {
    let first_line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let char_count = first_line.chars().count();
    if char_count <= max_len {
        return first_line.to_string();
    }
    let prefix: String = first_line.chars().take(max_len.saturating_sub(1)).collect();
    format!("{prefix}…")
}

fn collect_retained_checkpoint_refs(
    base: &Path,
    task_id: &str,
    active_state: &TaskState,
) -> HashSet<String> {
    let mut keep = HashSet::new();
    let add_from_messages = |messages: &[TaskMessage], keep: &mut HashSet<String>| {
        for m in messages {
            if let Some(ref cp) = m.checkpoint {
                if let Some(ref ref_name) = cp.ref_name
                    && !ref_name.is_empty()
                {
                    keep.insert(ref_name.clone());
                    if cp.index_tree.is_some() {
                        keep.insert(format!("{ref_name}-idx"));
                    }
                } else if cp.git_commit.is_some() {
                    let safe_tag = sanitize_ref_tag(&m.id);
                    let inferred = format!("refs/mangosteen/checkpoints/{task_id}/{safe_tag}");
                    keep.insert(format!("{inferred}-idx"));
                    keep.insert(inferred);
                }
            }
            if let Some(ref del) = m.delegation
                && !del.source_message_id.is_empty()
            {
                let safe_tag = sanitize_ref_tag(&del.source_message_id);
                keep.insert(format!("refs/mangosteen/checkpoints/{task_id}/{safe_tag}"));
            }
        }
    };

    add_from_messages(&active_state.messages, &mut keep);

    if let Ok(dir) = task_rewind_backups_dir(base, task_id)
        && dir.exists()
        && let Ok(entries) = list_dir_safe(&dir)
    {
        for entry in entries {
            if !entry.is_file || !entry.name.ends_with(".json") {
                continue;
            }
            let full = dir.join(&entry.name);
            if let Ok(parsed) = read_json_strict::<PersistedRewindBackup>(&full, 4 * 1024 * 1024) {
                add_from_messages(&parsed.previous_state.messages, &mut keep);
            }
        }
    }
    keep
}

fn prune_old_rewind_backups_and_refs(base: &Path, task_id: &str, active_state: &TaskState) {
    let wt_path = active_state.worktree.path.as_deref();
    if let Ok(dir) = task_rewind_backups_dir(base, task_id)
        && dir.exists()
        && let Ok(entries) = list_dir_safe(&dir)
    {
        let mut files: Vec<_> = entries
            .into_iter()
            .filter(|d| d.is_file && d.name.ends_with(".json"))
            .map(|d| {
                let full = dir.join(&d.name);
                let mtime_nanos = fs::metadata(&full)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|dur| dur.as_nanos())
                    .unwrap_or(0);
                (full, mtime_nanos)
            })
            .collect();
        files.sort_by_key(|a| std::cmp::Reverse(a.1));

        for (stale_full, _) in files.into_iter().skip(MAX_REWIND_BACKUPS) {
            if let Ok(parsed) =
                read_json_strict::<PersistedRewindBackup>(&stale_full, 4 * 1024 * 1024)
            {
                let ref_root = wt_path
                    .map(Path::new)
                    .filter(|p| p.exists())
                    .unwrap_or(base);
                if let Some(ref b_ref) = parsed.backup_ref_name {
                    delete_worktree_snapshot_ref(ref_root, b_ref);
                }
                if let Some(ref idx_ref) = parsed.index_backup_ref_name {
                    delete_worktree_snapshot_ref(ref_root, idx_ref);
                }
            }
            let _ = fs::remove_file(&stale_full);
        }
    }

    let keep_refs = collect_retained_checkpoint_refs(base, task_id, active_state);
    prune_task_checkpoint_refs(base, task_id, &keep_refs);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Captures both the current Git worktree state (including dirty edits & staged index) and `plan.md`
/// snapshot right before appending a user message / dispatching a turn.
pub async fn capture_task_message_checkpoint(
    project_root: &Path,
    task_id: &str,
    ref_tag: &str,
    opts: CaptureTaskWorktreeCheckpointOptions,
) -> MangosteenResult<TaskMessageCheckpoint> {
    let base = canonical_root(project_root)?;
    assert_task_id(task_id)?;
    let plan_md = read_task_plan_markdown(&base, task_id)?;
    let plan_hash = match plan_md {
        Some(ref md) => Some(save_task_plan_snapshot(&base, task_id, md)?),
        None => None,
    };
    let wt_snap = capture_task_worktree_checkpoint(&base, task_id, ref_tag, opts)
        .await
        .unwrap_or(CapturedWorktreeCheckpoint {
            git_commit: None,
            base_head: None,
            worktree_base_head: None,
            index_tree: None,
            ref_name: None,
            code_tree_hash: None,
        });
    Ok(TaskMessageCheckpoint {
        git_commit: wt_snap.git_commit,
        base_head: wt_snap.base_head,
        worktree_base_head: wt_snap.worktree_base_head,
        index_tree: wt_snap.index_tree,
        ref_name: wt_snap.ref_name,
        code_tree_hash: wt_snap.code_tree_hash,
        plan_hash,
        captured_at: now_millis_i64(),
    })
}

/// Computes a read-only preview of what rewinding to a specific user message will affect.
pub async fn preview_task_rewind(
    project_root: &Path,
    task_id: &str,
    message_id: &str,
) -> MangosteenResult<TaskRewindPreview> {
    let base = canonical_root(project_root)?;
    assert_task_id(task_id)?;
    let state = read_task_state(&base, task_id)?;
    let Some(target_idx) = state.messages.iter().position(|m| m.id == message_id) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "未找到目标消息",
        ));
    };
    let target_msg = &state.messages[target_idx];
    if target_msg.role != TaskMessageRole::User {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "只能回退到用户发送的消息节点",
        ));
    }

    let is_general = is_general_workspace(&base);
    let resolved = normalize_inferred_checkpoint_base_head(
        &state,
        resolve_target_code_checkpoint(&base, &state, target_idx),
    )
    .await;

    let mut can_restore_code = false;
    let mut affected_files = Vec::new();
    let mut diff_stats = TaskDiffStats::default();

    if let Some(ref git_commit) = resolved.git_commit
        && matches!(
            resolve_effective_worktree_base_head_for_rewind(&state, target_idx, &resolved).await,
            EffectiveBaseHeadCheck::Ok(_)
        )
    {
        let preview = preview_task_worktree_diff_against_commit(&base, task_id, git_commit).await?;
        can_restore_code = preview.valid;
        affected_files = preview.affected_files;
        diff_stats = preview.diff_stats;
    }

    let current_plan = read_task_plan_markdown(&base, task_id)?;
    let current_plan_hash = current_plan.as_deref().map(compute_task_plan_sha256);
    let plan_changes_detected = target_msg
        .checkpoint
        .as_ref()
        .is_some_and(|cp| cp.plan_hash.as_deref() != current_plan_hash.as_deref());

    let has_open_pr = state
        .delivery
        .as_ref()
        .and_then(|d| d.pr.as_ref())
        .is_some_and(|pr| pr.state == mgs_protocol::PrState::Open);

    Ok(TaskRewindPreview {
        message_id: target_msg.id.clone(),
        message_text: target_msg.text.clone(),
        messages_to_remove: (state.messages.len() - target_idx) as u64,
        can_restore_code,
        code_changes_detected: diff_stats.files_changed > 0
            || diff_stats.additions > 0
            || diff_stats.deletions > 0,
        plan_changes_detected,
        affected_files,
        diff_stats,
        has_delivery: state.delivery.is_some(),
        has_open_pr,
        is_general,
        checkpoint_kind: if can_restore_code {
            resolved.kind
        } else {
            CheckpointKind::None
        },
    })
}

/// Rewinds a task to right before a specific user message:
/// 1. Captures and strictly verifies a durable Git backup (working tree + staged index) BEFORE touching Git.
/// 2. Persists `${backupId}.json` to disk BEFORE resetting the worktree.
/// 3. Restores Worktree code & `plan.md` when requested (preserving excluded paths & staged index).
/// 4. Atomically mutates `task.json` (truncating messages, marking superseded runs `rewound: true`,
///    selectively preserving untouched `providerSessions`, reconciling compaction/checks/review).
/// 5. Records post-rewind revision & worktree fingerprint in the backup for stale-undo rejection.
pub async fn rewind_task_to_message(
    project_root: &Path,
    task_id: &str,
    input: RewindTaskToMessageInput,
) -> MangosteenResult<TaskRewindResult> {
    let base = canonical_root(project_root)?;
    assert_task_id(task_id)?;

    let current = read_task_state(&base, task_id)?;
    if current.status == TaskStatus::Closed {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidTransition,
            "任务已关闭，请先重新打开后再执行回退",
        ));
    }
    if current.messages.iter().any(|m| {
        m.delegation
            .as_ref()
            .is_some_and(|d| d.status == RunStatus::Running)
    }) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            "任务仍有运行中的只读委派，请先停止或等待结束后再回退",
        ));
    }

    let Some(target_idx) = current
        .messages
        .iter()
        .position(|m| m.id == input.message_id)
    else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "未找到目标消息",
        ));
    };
    let target_msg = current.messages[target_idx].clone();
    if target_msg.role != TaskMessageRole::User {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "只能回退到用户发送的消息节点",
        ));
    }

    let wants_code_restore = matches!(
        input.mode,
        TaskRewindMode::ConversationAndCode | TaskRewindMode::CodeOnly
    );
    let wants_conversation_truncate = matches!(
        input.mode,
        TaskRewindMode::ConversationAndCode | TaskRewindMode::ConversationOnly
    );

    let backup_id = format!("rwb-{}", random_hex_5_bytes());
    let prev_plan = read_task_plan_markdown(&base, task_id)?;
    let prev_plan_hash = match prev_plan {
        Some(ref md) => Some(save_task_plan_snapshot(&base, task_id, md)?),
        None => None,
    };

    let mut resolved_git = ResolvedCodeCheckpoint::none();
    let mut next_plan_patch: Option<PlanMarkdownPatch> = None;
    let mut will_restore_code = false;
    let mut will_restore_plan = false;

    if wants_code_restore {
        resolved_git = normalize_inferred_checkpoint_base_head(
            &current,
            resolve_target_code_checkpoint(&base, &current, target_idx),
        )
        .await;

        let has_plan_restore = target_msg
            .checkpoint
            .as_ref()
            .is_some_and(|cp| cp.plan_hash.as_deref() != prev_plan_hash.as_deref());

        if resolved_git.git_commit.is_none() && !has_plan_restore {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "该消息缺少可用的代码或方案检查点，请选择「仅回退对话」",
            ));
        }

        if resolved_git.git_commit.is_some() {
            match resolve_effective_worktree_base_head_for_rewind(
                &current,
                target_idx,
                &resolved_git,
            )
            .await
            {
                EffectiveBaseHeadCheck::Err(reason) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidTransition,
                        reason,
                    ));
                }
                EffectiveBaseHeadCheck::Ok(override_wbh) => {
                    if let Some(wbh) = override_wbh {
                        resolved_git.worktree_base_head = Some(wbh);
                    }
                    will_restore_code = true;
                }
            }
        }

        if has_plan_restore {
            let target_plan_hash = target_msg
                .checkpoint
                .as_ref()
                .and_then(|cp| cp.plan_hash.as_deref());
            match target_plan_hash {
                None => {
                    next_plan_patch = Some(PlanMarkdownPatch::Delete);
                    will_restore_plan = true;
                }
                Some(hash) => {
                    if let Some(snapshot) = read_task_plan_snapshot(&base, task_id, hash)? {
                        next_plan_patch = Some(PlanMarkdownPatch::Write(snapshot));
                        will_restore_plan = true;
                    }
                }
            }
        }
    }

    let rewind_wt_path = if will_restore_code
        && current.worktree.enabled
        && current
            .worktree
            .path
            .as_deref()
            .is_some_and(|p| Path::new(p).exists())
    {
        Some(canonical_root(Path::new(
            current.worktree.path.as_deref().unwrap(),
        ))?)
    } else {
        None
    };

    let execute_rewind = |parent_lease_id: Option<String>| {
        let base_c = base.clone();
        let tid = task_id.to_string();
        let backup_id_c = backup_id.clone();
        let target_msg_c = target_msg.clone();
        let current_c = current.clone();
        let prev_plan_hash_c = prev_plan_hash.clone();
        let resolved_git_c = resolved_git.clone();
        let next_plan_patch_c = next_plan_patch.clone();
        let mode = input.mode;
        async move {
            // Step 1: Capture and strictly verify the durable Git backup BEFORE modifying the worktree.
            let durable_git_backup = if will_restore_code {
                Some(
                    capture_worktree_durable_backup(
                        &base_c,
                        &tid,
                        &backup_id_c,
                        CaptureWorktreeDurableBackupOptions {
                            parent_lease_id: parent_lease_id.clone(),
                        },
                    )
                    .await?,
                )
            } else {
                None
            };

            // Step 2: Persist the undo backup JSON record to disk BEFORE executing git reset/clean.
            let backup_dir = task_rewind_backups_dir(&base_c, &tid)?;
            fs::create_dir_all(&backup_dir).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建回退备份目录失败: {err}"),
                )
            })?;
            let backup_file_name = format!("{backup_id_c}.json");
            let backup_path = resolve_safe_path(&backup_dir, &[backup_file_name.as_str()])?;
            let backup = PersistedRewindBackup {
                backup_id: backup_id_c.clone(),
                created_at: now_millis_i64(),
                target_message_id: target_msg_c.id.clone(),
                mode,
                restored_code: will_restore_code,
                restored_plan: will_restore_plan,
                previous_state: current_c.clone(),
                previous_plan_hash: prev_plan_hash_c,
                previous_git_head: durable_git_backup.as_ref().map(|b| b.head.clone()),
                previous_git_snapshot: durable_git_backup
                    .as_ref()
                    .map(|b| b.snapshot_commit.clone()),
                previous_index_tree: durable_git_backup
                    .as_ref()
                    .and_then(|b| b.index_tree.clone()),
                backup_ref_name: durable_git_backup
                    .as_ref()
                    .map(|b| b.backup_ref_name.clone()),
                index_backup_ref_name: durable_git_backup
                    .as_ref()
                    .and_then(|b| b.index_backup_ref_name.clone()),
                post_rewind_revision: None,
                post_rewind_code_tree_hash: None,
                post_rewind_index_tree_oid: None,
                post_rewind_plan_hash: None,
            };
            atomic_write_json(&backup_path, &backup, AtomicWriteOptions::default())?;

            // Step 3: Execute the destructive worktree restore now that the durable backup is verified on disk.
            let cached_index_entry = read_task_index(&base_c)?
                .tasks
                .into_iter()
                .find(|t| t.id == tid);
            let mut next_diff_stats = cached_index_entry
                .as_ref()
                .map(|e| e.diff_stats)
                .unwrap_or_default();
            let mut post_code_tree_hash: Option<String> = None;
            let mut post_index_tree_oid: Option<String> = None;

            if will_restore_code && let Some(ref git_commit) = resolved_git_c.git_commit {
                let git_res = restore_task_worktree_to_checkpoint(
                    &base_c,
                    &tid,
                    RestoreTaskWorktreeToCheckpointOptions {
                        git_commit: git_commit.clone(),
                        base_head: resolved_git_c.base_head.clone(),
                        worktree_base_head: resolved_git_c.worktree_base_head.clone(),
                        index_tree: resolved_git_c.index_tree.clone(),
                        parent_lease_id: parent_lease_id.clone(),
                    },
                )
                .await?;
                next_diff_stats = git_res.diff_stats;
                post_code_tree_hash = git_res.code_tree_hash;
                post_index_tree_oid = git_res.index_tree_oid;
            } else if wants_conversation_truncate
                && !is_general_workspace(&base_c)
                && current_c.worktree.enabled
                && let Ok(fp) = inspect_worktree_state_fingerprint(
                    &base_c,
                    &tid,
                    InspectWorktreeStateFingerprintOptions {
                        parent_lease_id: parent_lease_id.clone(),
                    },
                )
                .await
            {
                post_code_tree_hash = fp.code_tree_hash;
            }

            let mut effective_wt_for_base = current_c.worktree.clone();
            if will_restore_code && let Some(ref wbh) = resolved_git_c.worktree_base_head {
                effective_wt_for_base.base_head = wbh.clone();
            }

            let post_base_branch_head = if !is_general_workspace(&base_c) {
                resolve_base_branch_tip_async(
                    &base_c,
                    effective_wt_for_base.base_branch.as_deref(),
                    effective_wt_for_base.base_ref.as_deref(),
                )
                .await
            } else {
                None
            };
            let post_baseline_head = if !is_general_workspace(&base_c)
                && effective_wt_for_base.enabled
                && effective_wt_for_base
                    .path
                    .as_deref()
                    .is_some_and(|p| Path::new(p).exists())
            {
                let wt_canon =
                    canonical_root(Path::new(effective_wt_for_base.path.as_deref().unwrap())).ok();
                match wt_canon {
                    Some(w) => task_comparison_base_async(&w, &effective_wt_for_base)
                        .await
                        .or_else(|| effective_wt_for_base.base_head.clone())
                        .or_else(|| post_base_branch_head.clone()),
                    None => effective_wt_for_base
                        .base_head
                        .clone()
                        .or_else(|| post_base_branch_head.clone()),
                }
            } else {
                effective_wt_for_base
                    .base_head
                    .clone()
                    .or_else(|| post_base_branch_head.clone())
                    .or_else(|| {
                        cached_index_entry
                            .as_ref()
                            .and_then(|e| e.observed_baseline_head.clone())
                    })
            };

            let effective_post_code_tree_hash = post_code_tree_hash.clone().or_else(|| {
                cached_index_entry
                    .as_ref()
                    .and_then(|e| e.observed_code_tree_hash.clone())
            });
            let effective_post_base_branch_head = post_base_branch_head.clone().or_else(|| {
                cached_index_entry
                    .as_ref()
                    .and_then(|e| e.observed_base_branch_head.clone())
            });
            let effective_post_baseline_head = post_baseline_head
                .clone()
                .or_else(|| effective_post_base_branch_head.clone());

            // Step 4: Atomically mutate task.json (and plan.md when restored).
            let removed_messages = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
            let removed_counter = std::sync::Arc::clone(&removed_messages);
            let target_id_for_mut = target_msg_c.id.clone();
            let target_text_for_mut = target_msg_c.text.clone();
            let target_at_for_mut = target_msg_c.at;
            let resolved_wbh_for_mut = resolved_git_c.worktree_base_head.clone();
            let post_cth_for_mut = post_code_tree_hash.clone();
            let eff_cth_for_mut = effective_post_code_tree_hash.clone();
            let eff_bbh_for_mut = effective_post_base_branch_head.clone();
            let eff_blh_for_mut = effective_post_baseline_head.clone();

            let mutate_res = mutate_task(
                &base_c,
                &tid,
                Some(current_c.revision),
                move |latest, now| async move {
                    if latest.messages.iter().any(|m| {
                        m.delegation
                            .as_ref()
                            .is_some_and(|d| d.status == RunStatus::Running)
                    }) {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Conflict,
                            "任务仍有运行中的只读委派，请先停止或等待结束后再回退",
                        ));
                    }
                    let Some(idx) = latest
                        .messages
                        .iter()
                        .position(|m| m.id == target_id_for_mut)
                    else {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::NotFound,
                            "目标消息已变更，请刷新后重试",
                        ));
                    };

                    let mut next_worktree = latest.worktree.clone();
                    if will_restore_code && let Some(ref wbh) = resolved_wbh_for_mut {
                        next_worktree.base_head = wbh.clone();
                    }

                    if !wants_conversation_truncate {
                        let snippet = summarize_message_snippet(&target_text_for_mut, 48);
                        let sys_msg = TaskMessage {
                            delegation: None,
                            id: format!("msg-{}", random_hex_5_bytes()),
                            role: TaskMessageRole::System,
                            at: now,
                            text: if will_restore_plan && !will_restore_code {
                                format!("已将方案文档（plan.md）恢复到「{snippet}」之前的状态。")
                            } else {
                                format!("已将 Worktree 代码恢复到发送「{snippet}」前的检查点。")
                            },
                            mode: None,
                            run_id: None,
                            harness: None,
                            model: None,
                            effective_model: None,
                            model_fallback: None,
                            attachments: None,
                            mentions: None,
                            paste_blocks: None,
                            slash_command: None,
                            skill_name: None,
                            steps_summary: None,
                            blocks: None,
                            checkpoint: None,
                            review_report: None,
                            consultation: None,
                            checks_snapshot: None,
                            questions: None,
                        };
                        let mut next_messages = latest.messages.clone();
                        next_messages.push(sys_msg);
                        let has_evidence = latest
                            .latest_review
                            .as_ref()
                            .is_some_and(|r| r.evidence.is_some())
                            || next_messages.iter().any(|m| {
                                m.review_report
                                    .as_ref()
                                    .is_some_and(|r| r.evidence.is_some())
                            });
                        let code_only_review = if has_evidence {
                            let probe = TaskState {
                                worktree: next_worktree.clone(),
                                messages: next_messages.clone(),
                                latest_review: None,
                                ..latest.clone()
                            };
                            select_review(
                                &probe,
                                eff_cth_for_mut.as_deref(),
                                eff_bbh_for_mut.as_deref(),
                                eff_blh_for_mut.as_deref().map(Some),
                            )
                            .cloned()
                        } else {
                            latest.latest_review.clone()
                        };

                        let next_state = TaskState {
                            worktree: next_worktree,
                            messages: next_messages,
                            latest_review: code_only_review,
                            attention_reason: None,
                            ..latest
                        };
                        return Ok(TaskMutationOutput {
                            state: next_state,
                            plan_markdown: next_plan_patch_c,
                            diff_stats: Some(next_diff_stats),
                            preserve_updated_at: false,
                            observed_code_tree_hash: will_restore_code.then_some(eff_cth_for_mut),
                            observed_base_branch_head: will_restore_code.then_some(eff_bbh_for_mut),
                            observed_baseline_head: will_restore_code.then_some(eff_blh_for_mut),
                        });
                    }

                    let kept_messages: Vec<TaskMessage> = latest.messages[..idx].to_vec();
                    let removed_slice: Vec<TaskMessage> = latest.messages[idx..].to_vec();
                    removed_counter.store(
                        removed_slice.len() as u64,
                        std::sync::atomic::Ordering::SeqCst,
                    );

                    let removed_run_ids: HashSet<String> = removed_slice
                        .iter()
                        .filter_map(|m| m.run_id.clone())
                        .collect();
                    let mut rewound_runs = Vec::new();
                    let next_runs: Vec<AgentRunRecord> = latest
                        .runs
                        .iter()
                        .map(|run| {
                            if removed_run_ids.contains(&run.id)
                                || run.started_at >= target_at_for_mut
                            {
                                rewound_runs.push(run.clone());
                                let mut updated = run.clone();
                                updated.rewound = Some(true);
                                updated
                            } else {
                                run.clone()
                            }
                        })
                        .collect();

                    let kept_ids: HashSet<String> =
                        kept_messages.iter().map(|m| m.id.clone()).collect();
                    let preserved_provider_sessions = resolve_preserved_provider_sessions(
                        &latest.provider_sessions,
                        &kept_ids,
                        &removed_slice,
                        &rewound_runs,
                        post_cth_for_mut.as_deref(),
                    );
                    let compaction_survives = latest
                        .compacted_up_to_message_id
                        .as_deref()
                        .is_some_and(|id| kept_ids.contains(id));

                    let mut next_checks = latest.latest_checks.clone();
                    if next_checks
                        .as_ref()
                        .is_some_and(|c| c.ran_at >= target_at_for_mut)
                    {
                        next_checks = kept_messages
                            .iter()
                            .rev()
                            .find_map(|m| m.checks_snapshot.clone());
                    }

                    let has_evidence_reports = latest
                        .latest_review
                        .as_ref()
                        .is_some_and(|r| r.evidence.is_some())
                        || kept_messages.iter().any(|m| {
                            m.delegation.is_none()
                                && m.review_report
                                    .as_ref()
                                    .is_some_and(|r| r.evidence.is_some())
                        });

                    let mut next_review = latest.latest_review.clone();
                    if has_evidence_reports {
                        let probe = TaskState {
                            worktree: next_worktree.clone(),
                            messages: kept_messages.clone(),
                            latest_review: None,
                            ..latest.clone()
                        };
                        next_review = select_review(
                            &probe,
                            eff_cth_for_mut.as_deref(),
                            eff_bbh_for_mut.as_deref(),
                            eff_blh_for_mut.as_deref().map(Some),
                        )
                        .cloned();
                    } else if next_review
                        .as_ref()
                        .is_some_and(|r| r.reviewed_at >= target_at_for_mut)
                    {
                        next_review = kept_messages.iter().rev().find_map(|m| {
                            if m.delegation.is_some() {
                                return None;
                            }
                            let rep = m.review_report.as_ref()?;
                            if rep
                                .evidence
                                .as_ref()
                                .is_some_and(|e| e.coverage == ReviewEvidenceCoverage::Partial)
                            {
                                return None;
                            }
                            Some(rep.clone())
                        });
                    }

                    let (compacted_summary, compacted_up_to_message_id, compacted_files) =
                        if compaction_survives {
                            (
                                latest.compacted_summary.clone(),
                                latest.compacted_up_to_message_id.clone(),
                                latest.compacted_files.clone(),
                            )
                        } else {
                            (None, None, None)
                        };

                    let has_obs = eff_cth_for_mut.is_some() || eff_bbh_for_mut.is_some();
                    let next_state = TaskState {
                        worktree: next_worktree,
                        messages: kept_messages,
                        queued_turns: Vec::new(),
                        runs: next_runs,
                        provider_sessions: preserved_provider_sessions,
                        latest_checks: next_checks,
                        latest_review: next_review,
                        attention_reason: None,
                        compacted_summary,
                        compacted_up_to_message_id,
                        compacted_files,
                        ..latest
                    };
                    Ok(TaskMutationOutput {
                        state: next_state,
                        plan_markdown: next_plan_patch_c,
                        diff_stats: Some(next_diff_stats),
                        preserve_updated_at: false,
                        observed_code_tree_hash: has_obs.then_some(eff_cth_for_mut),
                        observed_base_branch_head: has_obs.then_some(eff_bbh_for_mut),
                        observed_baseline_head: has_obs.then_some(eff_blh_for_mut),
                    })
                },
            )
            .await;

            let updated_state = match mutate_res {
                Ok(st) => st,
                Err(err) => {
                    // Best-effort rollback of Git worktree from durable backup if task.json mutation failed.
                    if will_restore_code && let Some(ref b) = durable_git_backup {
                        let _ = restore_task_worktree_to_checkpoint(
                            &base_c,
                            &tid,
                            RestoreTaskWorktreeToCheckpointOptions {
                                git_commit: b.snapshot_commit.clone(),
                                base_head: Some(b.head.clone()),
                                worktree_base_head: None,
                                index_tree: b.index_tree.clone(),
                                parent_lease_id: parent_lease_id.clone(),
                            },
                        )
                        .await;
                    }
                    return Err(err);
                }
            };

            // Step 5: Stamp post-rewind revision & workspace fingerprints onto the backup for stale-undo validation.
            let post_plan = read_task_plan_markdown(&base_c, &tid)?;
            let post_plan_hash = post_plan.as_deref().map(compute_task_plan_sha256);
            let finalized_backup = PersistedRewindBackup {
                post_rewind_revision: Some(updated_state.revision),
                post_rewind_code_tree_hash: Some(post_code_tree_hash),
                post_rewind_index_tree_oid: Some(post_index_tree_oid),
                post_rewind_plan_hash: Some(post_plan_hash),
                ..backup
            };
            atomic_write_json(
                &backup_path,
                &finalized_backup,
                AtomicWriteOptions::default(),
            )?;

            Ok((
                updated_state,
                removed_messages.load(std::sync::atomic::Ordering::SeqCst),
                next_diff_stats,
            ))
        }
    };

    let (updated_state, removed_messages, next_diff_stats) = if let Some(ref wt_p) = rewind_wt_path
    {
        with_code_root_lock(
            wt_p,
            CodeRootLockMode::Write,
            lock_owner("worktree:rewind", task_id),
            None,
            |lease| execute_rewind(Some(lease.id.clone())),
        )
        .await?
    } else {
        execute_rewind(None).await?
    };

    prune_old_rewind_backups_and_refs(&base, task_id, &updated_state);

    Ok(TaskRewindResult {
        backup_id,
        mode: input.mode,
        removed_messages,
        restored_code: will_restore_code,
        restored_plan: will_restore_plan,
        restored_message: target_msg,
        diff_stats: next_diff_stats,
    })
}

/// Alias for [`rewind_task_to_message`].
pub async fn execute_task_rewind(
    project_root: &Path,
    task_id: &str,
    input: RewindTaskToMessageInput,
) -> MangosteenResult<TaskRewindResult> {
    rewind_task_to_message(project_root, task_id, input).await
}

/// Restores a task from a persisted rewind backup (one-click Undo Rewind).
/// Validates task revision, worktree state, and `plan.md` BEFORE modifying Git or task state
/// so stale undo requests can never overwrite newer turns, rewinds, or manual edits.
pub async fn undo_task_rewind(
    project_root: &Path,
    task_id: &str,
    backup_id: &str,
) -> MangosteenResult<UndoTaskRewindResult> {
    let base = canonical_root(project_root)?;
    assert_task_id(task_id)?;
    if !TOKEN_ID_RE.is_match(backup_id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的回退备份 ID",
        ));
    }
    let backup_dir = task_rewind_backups_dir(&base, task_id)?;
    if !backup_dir.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "该回退备份已过期或已被撤销",
        ));
    }
    let backup_file = format!("{backup_id}.json");
    let backup_path = resolve_safe_path(&backup_dir, &[backup_file.as_str()])?;
    if !backup_path.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "该回退备份已过期或已被撤销",
        ));
    }
    let backup: PersistedRewindBackup = read_json_strict(&backup_path, 4 * 1024 * 1024)?;

    // Guard 1: Verify task revision BEFORE touching Git or task.json.
    // Fail closed if `postRewindRevision` is missing (e.g. incomplete backup after a mid-rewind crash).
    let current = read_task_state(&base, task_id)?;
    if current.status == TaskStatus::Closed {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidTransition,
            "任务已关闭，请先重新打开后再撤销回退",
        ));
    }
    let Some(expected_post_rev) = backup.post_rewind_revision else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::RevisionConflict,
            "回退之后任务已产生新的对话或变更，为避免覆盖最新记录已拒绝撤销该次历史回退",
        ));
    };
    if current.revision != expected_post_rev {
        return Err(MangosteenError::new(
            MangosteenErrorCode::RevisionConflict,
            "回退之后任务已产生新的对话或变更，为避免覆盖最新记录已拒绝撤销该次历史回退",
        ));
    }

    let wt_path = if backup.restored_code
        && current.worktree.enabled
        && current
            .worktree
            .path
            .as_deref()
            .is_some_and(|p| Path::new(p).exists())
    {
        Some(canonical_root(Path::new(
            current.worktree.path.as_deref().unwrap(),
        ))?)
    } else {
        None
    };

    let execute_undo = |parent_lease_id: Option<String>| {
        let base_c = base.clone();
        let tid = task_id.to_string();
        let backup_id_c = backup_id.to_string();
        let backup_c = backup.clone();
        async move {
            // Re-verify revision inside the worktree write lease before touching Git.
            let locked_current = read_task_state(&base_c, &tid)?;
            if locked_current.status == TaskStatus::Closed {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidTransition,
                    "任务已关闭，请先重新打开后再撤销回退",
                ));
            }
            if locked_current.revision != expected_post_rev {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    "回退之后任务已产生新的对话或变更，为避免覆盖最新记录已拒绝撤销该次历史回退",
                ));
            }

            // Guard 2: Verify worktree state has not been manually modified since the rewind.
            if backup_c.restored_code {
                let live_fp = inspect_worktree_state_fingerprint(
                    &base_c,
                    &tid,
                    InspectWorktreeStateFingerprintOptions {
                        parent_lease_id: parent_lease_id.clone(),
                    },
                )
                .await?;
                match backup_c.post_rewind_code_tree_hash {
                    None => {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Conflict,
                            "回退之后工作区代码已被手动修改，为避免覆盖您的改动已阻止撤销回退",
                        ));
                    }
                    Some(ref expected_hash) if live_fp.code_tree_hash != *expected_hash => {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Conflict,
                            "回退之后工作区代码已被手动修改，为避免覆盖您的改动已阻止撤销回退",
                        ));
                    }
                    _ => {}
                }
                match backup_c.post_rewind_index_tree_oid {
                    None => {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Conflict,
                            "回退之后 Git 暂存区已被修改，为避免覆盖您的改动已阻止撤销回退",
                        ));
                    }
                    Some(ref expected_idx) if live_fp.index_tree_oid != *expected_idx => {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Conflict,
                            "回退之后 Git 暂存区已被修改，为避免覆盖您的改动已阻止撤销回退",
                        ));
                    }
                    _ => {}
                }
            }

            // Guard 3: Verify plan.md has not been modified since the rewind.
            if backup_c.restored_plan {
                let live_plan = read_task_plan_markdown(&base_c, &tid)?;
                let live_plan_hash = live_plan.as_deref().map(compute_task_plan_sha256);
                match backup_c.post_rewind_plan_hash {
                    None => {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Conflict,
                            "回退之后 plan.md 已被修改，为避免覆盖最新方案已阻止撤销回退",
                        ));
                    }
                    Some(ref expected_plan_hash) if live_plan_hash != *expected_plan_hash => {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Conflict,
                            "回退之后 plan.md 已被修改，为避免覆盖最新方案已阻止撤销回退",
                        ));
                    }
                    _ => {}
                }
            }

            let pre_undo_backup =
                if backup_c.restored_code && backup_c.previous_git_snapshot.is_some() {
                    let pre_tag = format!("{backup_id_c}-pre-undo");
                    Some(
                        capture_worktree_durable_backup(
                            &base_c,
                            &tid,
                            &pre_tag,
                            CaptureWorktreeDurableBackupOptions {
                                parent_lease_id: parent_lease_id.clone(),
                            },
                        )
                        .await?,
                    )
                } else {
                    None
                };

            let mut restored_code = false;
            let mut restored_plan = false;
            let mut next_diff_stats = read_task_index(&base_c)?
                .tasks
                .into_iter()
                .find(|t| t.id == tid)
                .map(|t| t.diff_stats)
                .unwrap_or_default();

            if backup_c.restored_code
                && let Some(ref prev_snap) = backup_c.previous_git_snapshot
            {
                let git_res = restore_task_worktree_to_checkpoint(
                    &base_c,
                    &tid,
                    RestoreTaskWorktreeToCheckpointOptions {
                        git_commit: prev_snap.clone(),
                        base_head: backup_c.previous_git_head.clone(),
                        worktree_base_head: Some(
                            backup_c.previous_state.worktree.base_head.clone(),
                        ),
                        index_tree: backup_c.previous_index_tree.clone(),
                        parent_lease_id: parent_lease_id.clone(),
                    },
                )
                .await?;
                restored_code = true;
                next_diff_stats = git_res.diff_stats;
            }

            let mut plan_patch: Option<PlanMarkdownPatch> = None;
            if backup_c.restored_plan {
                match backup_c.previous_plan_hash.as_deref() {
                    None => {
                        plan_patch = Some(PlanMarkdownPatch::Delete);
                        restored_plan = true;
                    }
                    Some(hash) => {
                        if let Some(snap) = read_task_plan_snapshot(&base_c, &tid, hash)? {
                            plan_patch = Some(PlanMarkdownPatch::Write(snap));
                            restored_plan = true;
                        }
                    }
                }
            }

            let prev_state_for_mut = backup_c.previous_state.clone();
            let mutate_res = mutate_task(
                &base_c,
                &tid,
                Some(expected_post_rev),
                move |latest, _now| async move {
                    let next_dispatch_seq = latest
                        .next_dispatch_seq
                        .unwrap_or(0)
                        .max(prev_state_for_mut.next_dispatch_seq.unwrap_or(0));
                    let next_state = TaskState {
                        provider_sessions: BTreeMap::new(),
                        next_dispatch_seq: Some(next_dispatch_seq),
                        ..prev_state_for_mut
                    };
                    Ok(TaskMutationOutput {
                        state: next_state,
                        plan_markdown: plan_patch,
                        diff_stats: Some(next_diff_stats),
                        preserve_updated_at: false,
                        observed_code_tree_hash: None,
                        observed_base_branch_head: None,
                        observed_baseline_head: None,
                    })
                },
            )
            .await;

            let mut keep_pre_undo_refs = false;
            let result = match mutate_res {
                Ok(next_state) => Ok(UndoTaskRewindResult {
                    state: next_state,
                    diff_stats: next_diff_stats,
                    restored_code,
                    restored_plan,
                }),
                Err(err) => {
                    let committed_on_disk = err
                        .details
                        .as_ref()
                        .and_then(|d| d.get("committed"))
                        .and_then(Value::as_bool)
                        == Some(true);
                    if committed_on_disk {
                        keep_pre_undo_refs = true;
                    } else if restored_code && let Some(ref pre) = pre_undo_backup {
                        let comp = restore_task_worktree_to_checkpoint(
                            &base_c,
                            &tid,
                            RestoreTaskWorktreeToCheckpointOptions {
                                git_commit: pre.snapshot_commit.clone(),
                                base_head: Some(pre.head.clone()),
                                worktree_base_head: Some(locked_current.worktree.base_head.clone()),
                                index_tree: pre.index_tree.clone(),
                                parent_lease_id: parent_lease_id.clone(),
                            },
                        )
                        .await;
                        if comp.is_err() {
                            keep_pre_undo_refs = true;
                        }
                    }
                    Err(err)
                }
            };

            if let Some(ref pre) = pre_undo_backup
                && !keep_pre_undo_refs
            {
                let pre_ref_root = locked_current
                    .worktree
                    .path
                    .as_deref()
                    .map(Path::new)
                    .filter(|p| p.exists())
                    .unwrap_or(base_c.as_path());
                delete_worktree_snapshot_ref(pre_ref_root, &pre.backup_ref_name);
                if let Some(ref idx_ref) = pre.index_backup_ref_name {
                    delete_worktree_snapshot_ref(pre_ref_root, idx_ref);
                }
            }

            result
        }
    };

    let undone = if let Some(ref wt_p) = wt_path {
        with_code_root_lock(
            wt_p,
            CodeRootLockMode::Write,
            lock_owner("worktree:undo-rewind", task_id),
            None,
            |lease| execute_undo(Some(lease.id.clone())),
        )
        .await?
    } else {
        execute_undo(None).await?
    };

    let ref_root = backup
        .previous_state
        .worktree
        .path
        .as_deref()
        .map(Path::new)
        .filter(|p| p.exists())
        .unwrap_or(base.as_path());
    if let Some(ref b_ref) = backup.backup_ref_name {
        delete_worktree_snapshot_ref(ref_root, b_ref);
    }
    if let Some(ref idx_ref) = backup.index_backup_ref_name {
        delete_worktree_snapshot_ref(ref_root, idx_ref);
    }
    let _ = fs::remove_file(&backup_path);

    prune_old_rewind_backups_and_refs(&base, task_id, &undone.state);

    Ok(undone)
}
