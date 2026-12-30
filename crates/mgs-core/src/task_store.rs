//! Atomic task and project metadata persistence, plan snapshots, effective signal computation,
//! and `.mangosteen/tasks/index.json` management.
//!
//! Mirrors `src/core/task_store.ts`.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::{
    MANGOSTEEN_DIR, MAX_PLAN_BYTES, MAX_TASK_BYTES, MangosteenError, MangosteenErrorCode,
    MangosteenResult, PrState, ProjectMetadata, ReviewEvidenceCoverage, ReviewReport,
    ReviewVerdict, SCHEMA_VERSION, SlashCommandKind, TaskBranchMode, TaskDeliveryMode,
    TaskDiffStats, TaskIndexEntry, TaskIndexFile, TaskMessage, TaskMessageRole, TaskPrLink,
    TaskPrSummary, TaskState, TaskStatus, resolve_effective_review_verdict as protocol_verdict,
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::fs::{
    AtomicWriteOptions, atomic_write_file, atomic_write_json, canonical_root, list_dir_safe,
    read_bounded_text, read_json_strict, resolve_safe_path, with_project_write_lock,
};
use crate::validate::{
    MarkdownKind, TASK_ID_RE, assert_task_id, validate_markdown_content, validate_project_metadata,
    validate_task_index, validate_task_state,
};

pub fn mangosteen_dir(root: &Path) -> MangosteenResult<PathBuf> {
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR])
}

pub fn project_meta_path(root: &Path) -> MangosteenResult<PathBuf> {
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "project.json"])
}

pub fn tasks_root_dir(root: &Path) -> MangosteenResult<PathBuf> {
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks"])
}

pub fn tasks_index_path(root: &Path) -> MangosteenResult<PathBuf> {
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", "index.json"])
}

pub fn task_dir(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", task_id])
}

pub fn task_json_path(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", task_id, "task.json"])
}

pub fn task_plan_path(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", task_id, "plan.md"])
}

pub fn task_handoff_path(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", task_id, "handoff.md"])
}

pub fn task_runs_dir(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", task_id, "runs"])
}

pub fn task_checks_dir(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", task_id, "checks"])
}

pub fn task_attachments_dir_path(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", task_id, "attachments"])
}

pub fn task_rewind_backups_dir(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let base = canonical_root(root)?;
    resolve_safe_path(&base, &[MANGOSTEEN_DIR, "tasks", task_id, "rewind-backups"])
}

pub fn compute_task_plan_sha256(markdown: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(markdown.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn save_task_plan_snapshot(
    root: &Path,
    task_id: &str,
    markdown: &str,
) -> MangosteenResult<String> {
    assert_task_id(task_id)?;
    let hash = compute_task_plan_sha256(markdown);
    let base = canonical_root(root)?;
    let snap_name = format!("plan-{hash}.md");
    let file_path = resolve_safe_path(
        &base,
        &[MANGOSTEEN_DIR, "tasks", task_id, "snapshots", &snap_name],
    )?;
    if !file_path.exists() {
        atomic_write_file(&file_path, markdown, AtomicWriteOptions::default())?;
    }
    Ok(hash)
}

pub fn read_task_plan_snapshot(
    root: &Path,
    task_id: &str,
    hash: &str,
) -> MangosteenResult<Option<String>> {
    assert_task_id(task_id)?;
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(None);
    }
    let base = canonical_root(root)?;
    let snap_name = format!("plan-{}.md", hash.to_ascii_lowercase());
    let file_path = resolve_safe_path(
        &base,
        &[MANGOSTEEN_DIR, "tasks", task_id, "snapshots", &snap_name],
    )?;
    if !file_path.exists() {
        return Ok(None);
    }
    match read_bounded_text(&file_path, MAX_PLAN_BYTES) {
        Ok(text) => Ok(Some(text)),
        Err(_) => Ok(None),
    }
}

/// Generates a random `task-<10 hex chars>` ID matching `TASK_ID_RE`.
pub fn generate_task_id() -> String {
    let bytes = Uuid::new_v4();
    format!("task-{}", hex::encode(&bytes.as_bytes()[..5]))
}

pub fn is_project_initialized(root: &Path) -> bool {
    read_project_meta(root).is_ok_and(|meta| meta.schema_version == SCHEMA_VERSION)
}

fn read_project_meta_file(root: &Path) -> MangosteenResult<Value> {
    let path = project_meta_path(root)?;
    read_json_strict(&path, 256 * 1024)
}

pub fn read_project_meta(root: &Path) -> MangosteenResult<ProjectMetadata> {
    let raw = read_project_meta_file(root)?;
    validate_project_metadata(&raw)
}

pub fn read_project_meta_or_null(root: &Path) -> MangosteenResult<Option<ProjectMetadata>> {
    match read_project_meta(root) {
        Ok(meta) => Ok(Some(meta)),
        Err(err)
            if matches!(
                err.code,
                MangosteenErrorCode::NotFound | MangosteenErrorCode::SchemaMismatch
            ) =>
        {
            Ok(None)
        }
        Err(err) => Err(err),
    }
}

pub fn write_project_meta(
    root: &Path,
    meta: &ProjectMetadata,
) -> MangosteenResult<ProjectMetadata> {
    let raw = serde_json::to_value(meta).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("project.json 序列化失败: {err}"),
        )
    })?;
    let validated = validate_project_metadata(&raw)?;
    let path = project_meta_path(root)?;
    atomic_write_json(&path, &validated, AtomicWriteOptions::default())?;
    Ok(validated)
}

pub fn ensure_git_local_exclude(root: &Path) -> MangosteenResult<()> {
    let base = canonical_root(root)?;
    let git_dir_path = base.join(".git");
    if !git_dir_path.exists() {
        return Ok(());
    }
    let resolved_git_dir = match fs::symlink_metadata(&git_dir_path) {
        Ok(st) if st.is_file() => {
            let Ok(content) = fs::read_to_string(&git_dir_path) else {
                return Ok(());
            };
            let trimmed = content.trim();
            let rest = trimmed
                .strip_prefix("gitdir:")
                .or_else(|| trimmed.strip_prefix("GITDIR:"))
                .or_else(|| {
                    if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("gitdir:") {
                        Some(&trimmed[7..])
                    } else {
                        None
                    }
                });
            match rest.map(str::trim).filter(|s| !s.is_empty()) {
                Some(rel) => {
                    let p = Path::new(rel);
                    if p.is_absolute() {
                        p.to_path_buf()
                    } else {
                        base.join(p)
                    }
                }
                None => git_dir_path,
            }
        }
        Ok(_) => git_dir_path,
        Err(_) => return Ok(()),
    };

    let exclude_path = resolved_git_dir.join("info").join("exclude");
    if let Some(parent) = exclude_path.parent()
        && fs::create_dir_all(parent).is_err()
    {
        return Ok(());
    }
    let existing = fs::read_to_string(&exclude_path).unwrap_or_default();
    if !existing
        .lines()
        .any(|l| matches!(l.trim(), "/.mangosteen/" | ".mangosteen/"))
    {
        let next = if existing.is_empty() || existing.ends_with('\n') {
            format!("{existing}/.mangosteen/\n")
        } else {
            format!("{existing}\n/.mangosteen/\n")
        };
        let _ = atomic_write_file(&exclude_path, &next, AtomicWriteOptions::default());
    }
    Ok(())
}

pub fn read_task_plan_markdown(root: &Path, task_id: &str) -> MangosteenResult<Option<String>> {
    let file_path = task_plan_path(root, task_id)?;
    if !file_path.exists() {
        return Ok(None);
    }
    match read_bounded_text(&file_path, MAX_PLAN_BYTES) {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.code == MangosteenErrorCode::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

pub fn write_task_plan_markdown(
    root: &Path,
    task_id: &str,
    markdown: &str,
) -> MangosteenResult<()> {
    validate_markdown_content(markdown, MarkdownKind::Plan, true)?;
    let file_path = task_plan_path(root, task_id)?;
    atomic_write_file(&file_path, markdown, AtomicWriteOptions::default())
}

pub fn delete_task_plan_markdown(root: &Path, task_id: &str) -> MangosteenResult<()> {
    let file_path = task_plan_path(root, task_id)?;
    if file_path.exists() {
        let _ = fs::remove_file(&file_path);
    }
    Ok(())
}

pub fn resolve_effective_review_verdict(review: Option<&ReviewReport>) -> Option<ReviewVerdict> {
    protocol_verdict(review)
}

pub fn to_task_pr_summary(pr: Option<&TaskPrLink>) -> Option<TaskPrSummary> {
    let pr = pr?;
    Some(TaskPrSummary {
        provider: pr.provider,
        number: pr.number,
        url: pr.url.clone(),
        state: pr.state,
        ci_status: pr.ci_status,
    })
}

/// Local equivalent of `findPendingAsyncQuestionMessage` in `src/core/elicitation.ts`,
/// kept self-contained so the Store track has zero compile-time coupling to Utils.
fn find_pending_async_question_message(messages: &[TaskMessage]) -> Option<&TaskMessage> {
    for msg in messages.iter().rev() {
        if msg.role == TaskMessageRole::System {
            continue;
        }
        if msg.role == TaskMessageRole::Assistant
            && msg.questions.as_ref().is_some_and(|q| !q.is_empty())
        {
            return Some(msg);
        }
        return None;
    }
    None
}

/// Local equivalent of `reviewKeys` / `selectReview` in `src/core/review_evidence.ts`.
fn review_evidence_keys(task: &TaskState, focus: &str) -> (String, String) {
    fn digest<T: serde::Serialize>(val: &T) -> String {
        let encoded = serde_json::to_string(val).unwrap_or_default();
        let mut h = Sha256::new();
        h.update(encoded.as_bytes());
        hex::encode(h.finalize())
    }
    let req_entries: Vec<(&str, &str, Option<&[_]>, Option<&[_]>)> = task
        .messages
        .iter()
        .filter(|m| {
            m.role == TaskMessageRole::User
                && (m.slash_command.is_none() || m.slash_command == Some(SlashCommandKind::Plan))
        })
        .map(|m| {
            (
                m.id.as_str(),
                m.text.as_str(),
                m.attachments.as_deref(),
                m.mentions.as_deref(),
            )
        })
        .collect();
    let requirements = digest(&req_entries);
    let scope = digest(&(
        "project-v1",
        task.worktree.base_head.as_deref(),
        task.worktree.base_ref.as_deref(),
        task.worktree.base_branch.as_deref(),
        focus.trim(),
    ));
    (requirements, scope)
}

fn select_review<'a>(
    task: &'a TaskState,
    tree: Option<&str>,
    tip: Option<&str>,
    baseline: Option<Option<&str>>,
) -> Option<&'a ReviewReport> {
    let previous = task.latest_review.as_ref();
    if task.status == TaskStatus::Closed {
        return previous;
    }
    let mut reports: Vec<&ReviewReport> = task
        .messages
        .iter()
        .filter(|m| m.delegation.is_none())
        .filter_map(|m| m.review_report.as_ref().filter(|r| r.evidence.is_some()))
        .collect();
    if let Some(prev) = previous
        && prev.evidence.is_some()
    {
        reports.push(prev);
    }
    if reports.is_empty() {
        return previous;
    }
    let (requirements, scope) = review_evidence_keys(task, "");
    let mut best: Option<&ReviewReport> = None;
    for report in reports {
        let Some(e) = report.evidence.as_ref() else {
            continue;
        };
        let (Some(t), Some(base_tip)) = (tree, tip) else {
            continue;
        };
        if report.reviewed_code_tree_hash.as_deref() != Some(t)
            || report.reviewed_base_branch_head.as_deref() != Some(base_tip)
            || e.coverage != ReviewEvidenceCoverage::Full
            || e.scope != scope
            || e.requirements != requirements
        {
            continue;
        }
        if let Some(baseline_opt) = baseline {
            let expected_baseline = baseline_opt.unwrap_or(base_tip);
            if e.baseline_head != expected_baseline {
                continue;
            }
        }
        let is_newer = best
            .and_then(|b| b.evidence.as_ref())
            .is_none_or(|be| e.dispatch_seq > be.dispatch_seq);
        if is_newer {
            best = Some(report);
        }
    }
    best
}

#[derive(Debug, Clone, Default)]
pub struct ObservedTaskContext<'a> {
    pub current_code_tree_hash: Option<&'a str>,
    pub current_base_branch_head: Option<&'a str>,
    /// `None` = caller did not supply baseline context (`undefined` in TS);
    /// `Some(None)` = explicitly `null`; `Some(Some(hash))` = explicit hash.
    pub current_baseline_head: Option<Option<&'a str>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EffectiveTaskSignals {
    pub checks_all_passed: Option<bool>,
    pub review_verdict: Option<ReviewVerdict>,
    pub has_pending_questions: bool,
    pub has_undelivered_changes: bool,
    pub checks_stale: bool,
    pub review_stale: bool,
    pub checks_base_drifted: bool,
    pub review_base_drifted: bool,
}

pub fn compute_effective_task_signals(
    state: &TaskState,
    opts: &ObservedTaskContext<'_>,
) -> EffectiveTaskSignals {
    let is_closed = state.status == TaskStatus::Closed;
    let current_code_tree_hash = if is_closed {
        None
    } else {
        opts.current_code_tree_hash
    };
    let current_base_branch_head = if is_closed {
        None
    } else {
        opts.current_base_branch_head
    };

    let checks_tree_stale = !is_closed
        && state.latest_checks.as_ref().is_some_and(|checks| {
            current_code_tree_hash.is_some_and(|h| checks.code_tree_hash.as_deref() != Some(h))
        });
    let checks_base_drifted = !is_closed
        && state.latest_checks.as_ref().is_some_and(|checks| {
            current_base_branch_head.is_some_and(|tip| {
                checks
                    .base_branch_head
                    .as_deref()
                    .is_some_and(|bh| bh != tip)
            })
        });
    let checks_stale = checks_tree_stale || checks_base_drifted;

    let review = select_review(
        state,
        current_code_tree_hash,
        current_base_branch_head,
        opts.current_baseline_head,
    );
    let archived = state
        .messages
        .iter()
        .rev()
        .find_map(|m| m.review_report.as_ref().filter(|r| r.evidence.is_some()));

    let review_tree_stale = !is_closed
        && review.is_some_and(|r| {
            current_code_tree_hash.is_some_and(|h| {
                r.reviewed_code_tree_hash
                    .as_deref()
                    .is_some_and(|rh| rh != h)
            })
        });

    let last = review.or(state.latest_review.as_ref()).or(archived);
    let review_base_drifted = !is_closed
        && last.is_some_and(|l| {
            current_base_branch_head.is_some_and(|tip| {
                let tip_drifted = l
                    .reviewed_base_branch_head
                    .as_deref()
                    .is_some_and(|rbh| rbh != tip);
                let baseline_drifted = l.evidence.as_ref().is_some_and(|ev| {
                    opts.current_baseline_head.is_some_and(|b_opt| {
                        let expected = b_opt.unwrap_or(tip);
                        ev.baseline_head != expected
                    })
                });
                tip_drifted || baseline_drifted
            })
        });
    let review_stale = review_tree_stale
        || review_base_drifted
        || (!is_closed && review.is_none() && archived.is_some());

    let open_pr_delivered_at = if !is_closed {
        state.delivery.as_ref().and_then(|d| {
            if d.mode == TaskDeliveryMode::Pr
                && d.pr.as_ref().is_some_and(|pr| pr.state == PrState::Open)
            {
                Some(d.delivered_at)
            } else {
                None
            }
        })
    } else {
        None
    };

    let checks_failed_covered_by_pr = open_pr_delivered_at.is_some_and(|delivered_at| {
        state
            .latest_checks
            .as_ref()
            .is_some_and(|c| !c.all_passed && c.ran_at <= delivered_at)
    });

    let checks_all_passed = match state.latest_checks.as_ref() {
        Some(c) if !checks_stale && !checks_failed_covered_by_pr => {
            if c.all_passed {
                if c.partial == Some(true) {
                    None
                } else {
                    Some(true)
                }
            } else {
                Some(false)
            }
        }
        _ => None,
    };

    let effective_raw_verdict = if !review_stale {
        resolve_effective_review_verdict(review)
    } else {
        None
    };
    let review_verdict = match (effective_raw_verdict, open_pr_delivered_at, review) {
        (Some(ReviewVerdict::Concern | ReviewVerdict::Block), Some(delivered_at), Some(r))
            if r.reviewed_at <= delivered_at =>
        {
            None
        }
        (v, _, _) => v,
    };

    let pending_question_msg = if !is_closed {
        find_pending_async_question_message(&state.messages)
    } else {
        None
    };
    let has_pending_questions = pending_question_msg
        .is_some_and(|msg| open_pr_delivered_at.is_none_or(|del_at| msg.at > del_at));

    let mut has_undelivered_changes = false;
    if let (Some(delivered_at), Some(delivery)) = (open_pr_delivered_at, state.delivery.as_ref()) {
        if let (Some(cur_tree), Some(del_tree)) =
            (current_code_tree_hash, delivery.code_tree_hash.as_deref())
        {
            has_undelivered_changes = cur_tree != del_tree;
        } else {
            has_undelivered_changes = state.runs.iter().any(|r| {
                r.rewound != Some(true)
                    && r.code_changed == Some(true)
                    && r.ended_at.unwrap_or(r.started_at) > delivered_at
            });
        }
    }

    EffectiveTaskSignals {
        checks_all_passed,
        review_verdict,
        has_pending_questions,
        has_undelivered_changes,
        checks_stale,
        review_stale,
        checks_base_drifted,
        review_base_drifted,
    }
}

pub fn to_task_index_entry(
    root: &Path,
    state: &TaskState,
    diff_stats: TaskDiffStats,
    opts: &ObservedTaskContext<'_>,
) -> MangosteenResult<TaskIndexEntry> {
    let has_plan = task_plan_path(root, &state.id)?.exists();
    let signals = compute_effective_task_signals(state, opts);
    let pr = to_task_pr_summary(state.delivery.as_ref().and_then(|d| d.pr.as_ref()));
    let is_closed = state.status == TaskStatus::Closed;
    let observed_code_tree_hash = if !is_closed {
        opts.current_code_tree_hash.map(ToString::to_string)
    } else {
        None
    };
    let observed_base_branch_head = if !is_closed {
        opts.current_base_branch_head.map(ToString::to_string)
    } else {
        None
    };
    let observed_baseline_head = if !is_closed {
        opts.current_baseline_head
            .flatten()
            .map(ToString::to_string)
    } else {
        None
    };

    Ok(TaskIndexEntry {
        id: state.id.clone(),
        title: state.title.clone(),
        status: state.status,
        pinned: if state.pinned == Some(true) {
            Some(true)
        } else {
            None
        },
        mode: Some(state.mode),
        tier: state.tier,
        branch: state.worktree.branch.clone(),
        base_branch: state.worktree.base_branch.clone(),
        branch_mode: Some(
            state
                .worktree
                .branch_mode
                .unwrap_or(if state.worktree.enabled {
                    TaskBranchMode::Spawn
                } else {
                    TaskBranchMode::MainDir
                }),
        ),
        worktree_path: state.worktree.path.clone(),
        has_plan,
        message_count: state.messages.len() as u64,
        queued_count: state.queued_turns.len() as u64,
        checks_all_passed: signals.checks_all_passed,
        review_verdict: signals.review_verdict,
        has_delivery: state.delivery.is_some(),
        pr,
        has_undelivered_changes: if signals.has_undelivered_changes {
            Some(true)
        } else {
            None
        },
        observed_code_tree_hash,
        observed_base_branch_head,
        observed_baseline_head,
        attention_reason: state.attention_reason.clone(),
        has_pending_questions: if signals.has_pending_questions {
            Some(true)
        } else {
            None
        },
        diff_stats,
        created_at: state.created_at,
        updated_at: state.updated_at,
        closed_at: state.closed_at,
    })
}

pub fn read_task_state(root: &Path, task_id: &str) -> MangosteenResult<TaskState> {
    let file_path = task_json_path(root, task_id)?;
    let raw: Value = read_json_strict(&file_path, MAX_TASK_BYTES)?;
    validate_task_state(&raw)
}

pub fn read_task_state_or_null(root: &Path, task_id: &str) -> MangosteenResult<Option<TaskState>> {
    match read_task_state(root, task_id) {
        Ok(state) => Ok(Some(state)),
        Err(err) if err.code == MangosteenErrorCode::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

pub fn compare_task_index_entries(a: &TaskIndexEntry, b: &TaskIndexEntry) -> Ordering {
    let pin_a = u8::from(a.pinned == Some(true));
    let pin_b = u8::from(b.pinned == Some(true));
    pin_b
        .cmp(&pin_a)
        .then_with(|| b.updated_at.cmp(&a.updated_at))
}

pub fn rebuild_task_index(
    root: &Path,
    existing_diff_stats: Option<&HashMap<String, TaskDiffStats>>,
) -> MangosteenResult<TaskIndexFile> {
    let dir = tasks_root_dir(root)?;
    let mut entries = Vec::new();
    if dir.exists() {
        for dirent in list_dir_safe(&dir)? {
            if !dirent.is_dir || !TASK_ID_RE.is_match(&dirent.name) {
                continue;
            }
            if let Ok(state) = read_task_state(root, &dirent.name) {
                let stats = existing_diff_stats
                    .and_then(|m| m.get(&state.id).copied())
                    .unwrap_or_default();
                if let Ok(entry) =
                    to_task_index_entry(root, &state, stats, &ObservedTaskContext::default())
                {
                    entries.push(entry);
                }
            }
        }
    }
    entries.sort_by(compare_task_index_entries);
    let index_file = TaskIndexFile {
        schema_version: SCHEMA_VERSION,
        tasks: entries,
    };
    if mangosteen_dir(root)?.exists() {
        atomic_write_json(
            &tasks_index_path(root)?,
            &index_file,
            AtomicWriteOptions::non_durable(),
        )?;
    }
    Ok(index_file)
}

pub fn read_task_index(root: &Path) -> MangosteenResult<TaskIndexFile> {
    let idx_path = tasks_index_path(root)?;
    if !idx_path.exists() {
        return rebuild_task_index(root, None);
    }
    let parsed: MangosteenResult<(Value, TaskIndexFile)> = (|| {
        let raw: Value = read_json_strict(&idx_path, 1024 * 1024)?;
        let validated = validate_task_index(&raw)?;
        Ok((raw, validated))
    })();
    let (raw, validated) = match parsed {
        Ok(pair) => pair,
        Err(_) => return rebuild_task_index(root, None),
    };

    let raw_tasks = raw.get("tasks").and_then(Value::as_array);
    let needs_pr_backfill = raw_tasks.is_some_and(|arr| {
        arr.iter().any(|item| {
            item.as_object().is_some_and(|obj| {
                obj.get("hasDelivery").and_then(Value::as_bool) == Some(true)
                    && !obj.contains_key("pr")
            })
        })
    });
    if !needs_pr_backfill {
        return Ok(validated);
    }
    let base = canonical_root(root)?;
    let mut tasks = Vec::with_capacity(validated.tasks.len());
    for (idx, item) in validated.tasks.into_iter().enumerate() {
        let missing_pr_key = raw_tasks
            .and_then(|arr| arr.get(idx))
            .and_then(Value::as_object)
            .is_some_and(|obj| !obj.contains_key("pr"));
        if !item.has_delivery || !missing_pr_key {
            tasks.push(item);
            continue;
        }
        if let Ok(Some(state)) = read_task_state_or_null(&base, &item.id)
            && let Ok(recomputed) = to_task_index_entry(
                &base,
                &state,
                item.diff_stats,
                &ObservedTaskContext::default(),
            )
        {
            tasks.push(recomputed);
        } else {
            let mut copy = item;
            copy.pr = None;
            tasks.push(copy);
        }
    }
    Ok(TaskIndexFile {
        schema_version: validated.schema_version,
        tasks,
    })
}

fn task_index_entry_equals(a: &TaskIndexEntry, b: &TaskIndexEntry) -> bool {
    a.id == b.id
        && a.title == b.title
        && a.status == b.status
        && (a.pinned == Some(true)) == (b.pinned == Some(true))
        && a.mode == b.mode
        && a.tier == b.tier
        && a.branch == b.branch
        && a.base_branch == b.base_branch
        && a.branch_mode == b.branch_mode
        && a.worktree_path == b.worktree_path
        && a.has_plan == b.has_plan
        && a.message_count == b.message_count
        && a.queued_count == b.queued_count
        && a.checks_all_passed == b.checks_all_passed
        && a.review_verdict == b.review_verdict
        && a.has_delivery == b.has_delivery
        && a.pr == b.pr
        && (a.has_undelivered_changes == Some(true)) == (b.has_undelivered_changes == Some(true))
        && a.observed_code_tree_hash == b.observed_code_tree_hash
        && a.observed_baseline_head == b.observed_baseline_head
        && a.observed_base_branch_head == b.observed_base_branch_head
        && a.attention_reason == b.attention_reason
        && (a.has_pending_questions == Some(true)) == (b.has_pending_questions == Some(true))
        && a.diff_stats == b.diff_stats
        && a.created_at == b.created_at
        && a.updated_at == b.updated_at
        && a.closed_at == b.closed_at
}

#[derive(Debug, Clone, Default)]
struct ObservedOverride {
    code_tree_hash: Option<Option<String>>,
    base_branch_head: Option<Option<String>>,
    baseline_head: Option<Option<String>>,
}

fn upsert_index_entry_unlocked(
    root: &Path,
    state: &TaskState,
    diff_stats: Option<TaskDiffStats>,
    durable: bool,
    observed: &ObservedOverride,
) -> MangosteenResult<()> {
    let current = read_task_index(root)?;
    let prev = current.tasks.iter().find(|item| item.id == state.id);
    let can_reuse_observed = state.status != TaskStatus::Closed
        && (!state.worktree.enabled || state.worktree.path.is_some());

    let current_code_tree_hash = match &observed.code_tree_hash {
        Some(v) => v.as_deref(),
        None if can_reuse_observed => prev.and_then(|p| p.observed_code_tree_hash.as_deref()),
        None => None,
    };
    let current_base_branch_head = match &observed.base_branch_head {
        Some(v) => v.as_deref(),
        None if can_reuse_observed => prev.and_then(|p| p.observed_base_branch_head.as_deref()),
        None => None,
    };
    let current_baseline_head = match &observed.baseline_head {
        Some(v) => Some(v.as_deref()),
        None if can_reuse_observed => prev
            .and_then(|p| p.observed_baseline_head.as_deref())
            .map(Some),
        None => None,
    };

    let stats = diff_stats
        .or_else(|| prev.map(|p| p.diff_stats))
        .unwrap_or_default();
    let next_entry = to_task_index_entry(
        root,
        state,
        stats,
        &ObservedTaskContext {
            current_code_tree_hash,
            current_base_branch_head,
            current_baseline_head,
        },
    )?;

    if prev.is_some_and(|p| task_index_entry_equals(p, &next_entry)) {
        return Ok(());
    }

    let mut next_tasks: Vec<TaskIndexEntry> = Vec::with_capacity(current.tasks.len() + 1);
    next_tasks.push(next_entry);
    for item in current.tasks {
        if item.id != state.id {
            next_tasks.push(item);
        }
    }
    next_tasks.sort_by(compare_task_index_entries);
    let idx_file = TaskIndexFile {
        schema_version: SCHEMA_VERSION,
        tasks: next_tasks,
    };
    atomic_write_json(
        &tasks_index_path(root)?,
        &idx_file,
        AtomicWriteOptions {
            mode: None,
            durable,
        },
    )
}

fn remove_index_entry_unlocked(root: &Path, task_id: &str) -> MangosteenResult<()> {
    let current = read_task_index(root)?;
    let next_tasks: Vec<TaskIndexEntry> = current
        .tasks
        .into_iter()
        .filter(|item| item.id != task_id)
        .collect();
    let idx_file = TaskIndexFile {
        schema_version: SCHEMA_VERSION,
        tasks: next_tasks,
    };
    atomic_write_json(
        &tasks_index_path(root)?,
        &idx_file,
        AtomicWriteOptions::default(),
    )
}

fn serialize_task_state_within_limit(state: &TaskState) -> Option<String> {
    if let Ok(mut pretty) = serde_json::to_string_pretty(state) {
        pretty.push('\n');
        if pretty.len() <= MAX_TASK_BYTES {
            return Some(pretty);
        }
    }
    if let Ok(mut compact) = serde_json::to_string(state) {
        compact.push('\n');
        if compact.len() <= MAX_TASK_BYTES {
            return Some(compact);
        }
    }
    None
}

fn serialize_task_state_or_throw(state: &TaskState) -> MangosteenResult<String> {
    serialize_task_state_within_limit(state).ok_or_else(|| {
        MangosteenError::new(
            MangosteenErrorCode::PayloadTooLarge,
            format!(
                "task.json 序列化后超过上限（{MAX_TASK_BYTES} 字节），已拒绝写入以保留原记录可读"
            ),
        )
    })
}

fn now_millis_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub async fn create_task_record(
    root: &Path,
    state: &TaskState,
    initial_plan_markdown: Option<&str>,
) -> MangosteenResult<TaskState> {
    let base = canonical_root(root)?;
    let state_clone = state.clone();
    let plan_clone = initial_plan_markdown.map(ToString::to_string);
    let base_for_closure = base.clone();
    with_project_write_lock(&base, move || async move {
        let base = base_for_closure;
        let raw = serde_json::to_value(&state_clone).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("task.json 序列化失败: {err}"),
            )
        })?;
        let validated = validate_task_state(&raw)?;
        let serialized = serialize_task_state_or_throw(&validated)?;
        if let Some(plan) = plan_clone.as_deref() {
            validate_markdown_content(plan, MarkdownKind::Plan, true)?;
        }
        fs::create_dir_all(task_dir(&base, &validated.id)?).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建任务目录失败: {err}"),
            )
        })?;
        atomic_write_file(
            &task_json_path(&base, &validated.id)?,
            &serialized,
            AtomicWriteOptions::default(),
        )?;
        if let Some(plan) = plan_clone.as_deref() {
            write_task_plan_markdown(&base, &validated.id, plan)?;
        }
        upsert_index_entry_unlocked(&base, &validated, None, true, &ObservedOverride::default())?;
        Ok(validated)
    })
    .await
}

/// Optional plan mutation for [`mutate_task`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanMarkdownPatch {
    Delete,
    Write(String),
}

/// Output of a [`mutate_task`] callback.
#[derive(Debug, Clone)]
pub struct TaskMutationOutput {
    pub state: TaskState,
    pub plan_markdown: Option<PlanMarkdownPatch>,
    pub diff_stats: Option<TaskDiffStats>,
    pub preserve_updated_at: bool,
    pub observed_code_tree_hash: Option<Option<String>>,
    pub observed_base_branch_head: Option<Option<String>>,
    pub observed_baseline_head: Option<Option<String>>,
}

impl TaskMutationOutput {
    pub fn state_only(state: TaskState) -> Self {
        Self {
            state,
            plan_markdown: None,
            diff_stats: None,
            preserve_updated_at: false,
            observed_code_tree_hash: None,
            observed_base_branch_head: None,
            observed_baseline_head: None,
        }
    }
}

pub async fn mutate_task<F, Fut>(
    root: &Path,
    task_id: &str,
    expected_revision: Option<u64>,
    mutator: F,
) -> MangosteenResult<TaskState>
where
    F: FnOnce(TaskState, i64) -> Fut,
    Fut: Future<Output = MangosteenResult<TaskMutationOutput>>,
{
    let base = canonical_root(root)?;
    assert_task_id(task_id)?;
    let task_id_owned = task_id.to_string();
    let base_for_closure = base.clone();
    with_project_write_lock(&base, move || async move {
        let base = base_for_closure;
        let current = read_task_state(&base, &task_id_owned)?;
        if let Some(exp) = expected_revision
            && current.revision != exp
        {
            let mut details = Map::new();
            details.insert("expectedRevision".into(), Value::from(exp));
            details.insert("actualRevision".into(), Value::from(current.revision));
            return Err(MangosteenError::with_details(
                MangosteenErrorCode::RevisionConflict,
                format!("任务 {task_id_owned} 已被其他操作更新，请刷新后重试"),
                details,
            ));
        }
        let now = now_millis_i64();
        let res = mutator(current.clone(), now).await?;
        if res.state == current && res.plan_markdown.is_none() && res.diff_stats.is_none() {
            return Ok(current);
        }
        if let Some(PlanMarkdownPatch::Write(ref md)) = res.plan_markdown {
            validate_markdown_content(md, MarkdownKind::Plan, true)?;
        }

        let mut candidate = res.state;
        candidate.revision = current.revision.saturating_add(1);
        candidate.updated_at = if res.preserve_updated_at {
            current.updated_at
        } else {
            now.max(candidate.updated_at)
        };
        let raw = serde_json::to_value(&candidate).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("task.json 序列化失败: {err}"),
            )
        })?;
        let next = validate_task_state(&raw)?;
        let serialized = serialize_task_state_or_throw(&next)?;
        atomic_write_file(
            &task_json_path(&base, &task_id_owned)?,
            &serialized,
            AtomicWriteOptions::default(),
        )?;

        let post_res: MangosteenResult<()> = (|| {
            match res.plan_markdown {
                Some(PlanMarkdownPatch::Delete) => {
                    delete_task_plan_markdown(&base, &task_id_owned)?;
                }
                Some(PlanMarkdownPatch::Write(ref md)) => {
                    write_task_plan_markdown(&base, &task_id_owned, md)?;
                }
                None => {}
            }
            upsert_index_entry_unlocked(
                &base,
                &next,
                res.diff_stats,
                false,
                &ObservedOverride {
                    code_tree_hash: res.observed_code_tree_hash,
                    base_branch_head: res.observed_base_branch_head,
                    baseline_head: res.observed_baseline_head,
                },
            )?;
            Ok(())
        })();

        if let Err(mut err) = post_res {
            err = err.with_detail("committed", Value::Bool(true));
            return Err(err);
        }
        Ok(next)
    })
    .await
}

fn apply_index_diff_and_signals(
    base: &Path,
    task_id: &str,
    prev: &TaskIndexEntry,
    diff_stats: TaskDiffStats,
    opts: &ObservedTaskContext<'_>,
    has_workspace_context: bool,
) -> TaskIndexEntry {
    let mut next_entry = prev.clone();
    next_entry.diff_stats = diff_stats;
    if has_workspace_context && let Ok(Some(state)) = read_task_state_or_null(base, task_id) {
        let signals = compute_effective_task_signals(&state, opts);
        let should_cache_observed = state.status != TaskStatus::Closed
            && (state.latest_checks.is_some()
                || state.latest_review.is_some()
                || state.messages.iter().any(|m| {
                    m.review_report
                        .as_ref()
                        .is_some_and(|r| r.evidence.is_some())
                })
                || state
                    .delivery
                    .as_ref()
                    .and_then(|d| d.pr.as_ref())
                    .is_some_and(|pr| pr.state == PrState::Open));
        next_entry.checks_all_passed = signals.checks_all_passed;
        next_entry.review_verdict = signals.review_verdict;
        next_entry.pr = to_task_pr_summary(state.delivery.as_ref().and_then(|d| d.pr.as_ref()));
        next_entry.has_undelivered_changes = if signals.has_undelivered_changes {
            Some(true)
        } else {
            None
        };
        next_entry.has_pending_questions = if signals.has_pending_questions {
            Some(true)
        } else {
            None
        };
        next_entry.observed_code_tree_hash = if should_cache_observed {
            opts.current_code_tree_hash.map(ToString::to_string)
        } else {
            None
        };
        next_entry.observed_baseline_head = if should_cache_observed {
            opts.current_baseline_head
                .flatten()
                .map(ToString::to_string)
        } else {
            None
        };
        next_entry.observed_base_branch_head = if should_cache_observed {
            opts.current_base_branch_head.map(ToString::to_string)
        } else {
            None
        };
    }
    next_entry
}

#[derive(Debug, Clone, Default)]
pub struct UpdateIndexDiffStatsOptions {
    pub current_code_tree_hash: Option<Option<String>>,
    pub current_base_branch_head: Option<Option<String>>,
    pub current_baseline_head: Option<Option<String>>,
}

pub async fn update_task_index_diff_stats(
    root: &Path,
    task_id: &str,
    diff_stats: TaskDiffStats,
    opts: UpdateIndexDiffStatsOptions,
) -> MangosteenResult<()> {
    let base = canonical_root(root)?;
    assert_task_id(task_id)?;
    let Some(fast_entry) = read_task_index(&base)?
        .tasks
        .into_iter()
        .find(|item| item.id == task_id)
    else {
        return Ok(());
    };
    let diff_unchanged = fast_entry.diff_stats == diff_stats;
    let has_workspace_context = opts.current_code_tree_hash.is_some()
        || opts.current_base_branch_head.is_some()
        || opts.current_baseline_head.is_some();
    let observed_hash_changed = has_workspace_context
        && fast_entry.status != TaskStatus::Closed
        && (opts
            .current_code_tree_hash
            .as_ref()
            .is_some_and(|v| fast_entry.observed_code_tree_hash.as_deref() != v.as_deref())
            || opts
                .current_baseline_head
                .as_ref()
                .is_some_and(|v| fast_entry.observed_baseline_head.as_deref() != v.as_deref())
            || opts
                .current_base_branch_head
                .as_ref()
                .is_some_and(|v| fast_entry.observed_base_branch_head.as_deref() != v.as_deref()));
    let may_change_signals = has_workspace_context
        && (observed_hash_changed
            || fast_entry.checks_all_passed.is_some()
            || fast_entry.review_verdict.is_some()
            || fast_entry
                .pr
                .as_ref()
                .is_some_and(|pr| pr.state == PrState::Open)
            || fast_entry.has_undelivered_changes == Some(true));
    if diff_unchanged && !may_change_signals {
        return Ok(());
    }

    let ctx = ObservedTaskContext {
        current_code_tree_hash: opts
            .current_code_tree_hash
            .as_ref()
            .and_then(|v| v.as_deref()),
        current_base_branch_head: opts
            .current_base_branch_head
            .as_ref()
            .and_then(|v| v.as_deref()),
        current_baseline_head: opts.current_baseline_head.as_ref().map(|v| v.as_deref()),
    };

    // Pre-check outside the project write lock so no-op reads never create `.lock`.
    let fast_next = apply_index_diff_and_signals(
        &base,
        task_id,
        &fast_entry,
        diff_stats,
        &ctx,
        has_workspace_context,
    );
    if task_index_entry_equals(&fast_entry, &fast_next) {
        return Ok(());
    }

    let task_id_owned = task_id.to_string();
    let base_for_closure = base.clone();
    with_project_write_lock(&base, move || async move {
        let base = base_for_closure;
        let mut current = read_task_index(&base)?;
        let Some(idx) = current
            .tasks
            .iter()
            .position(|item| item.id == task_id_owned)
        else {
            return Ok(());
        };
        let ctx_inner = ObservedTaskContext {
            current_code_tree_hash: opts
                .current_code_tree_hash
                .as_ref()
                .and_then(|v| v.as_deref()),
            current_base_branch_head: opts
                .current_base_branch_head
                .as_ref()
                .and_then(|v| v.as_deref()),
            current_baseline_head: opts.current_baseline_head.as_ref().map(|v| v.as_deref()),
        };
        let prev = &current.tasks[idx];
        let next_entry = apply_index_diff_and_signals(
            &base,
            &task_id_owned,
            prev,
            diff_stats,
            &ctx_inner,
            has_workspace_context,
        );
        if task_index_entry_equals(prev, &next_entry) {
            return Ok(());
        }
        current.tasks[idx] = next_entry;
        let idx_file = TaskIndexFile {
            schema_version: SCHEMA_VERSION,
            tasks: current.tasks,
        };
        atomic_write_json(
            &tasks_index_path(&base)?,
            &idx_file,
            AtomicWriteOptions::non_durable(),
        )
    })
    .await
}

pub async fn delete_task_record(root: &Path, task_id: &str) -> MangosteenResult<()> {
    let base = canonical_root(root)?;
    assert_task_id(task_id)?;
    let task_id_owned = task_id.to_string();
    let base_for_closure = base.clone();
    with_project_write_lock(&base, move || async move {
        let base = base_for_closure;
        let dir = task_dir(&base, &task_id_owned)?;
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
        remove_index_entry_unlocked(&base, &task_id_owned)
    })
    .await
}
