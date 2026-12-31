//! Review workspace snapshot capture, filtered commit construction, direct/pinned-copy modes,
//! temporary isolated materialization, and superseded review artifact pruning.
//!
//! Mirrors `src/hub/executor/review_workspace.ts`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

use mgs_core::engine::{
    CaptureTaskReviewSnapshotOptions, capture_task_review_snapshot, delete_worktree_snapshot_ref,
    prune_task_review_refs, read_task_state_or_null, resolve_base_branch_tip_async,
    review_ref_name, task_runs_dir,
};
use mgs_core::fs::{AtomicWriteOptions, atomic_write_file, canonical_root, list_dir_safe};
use mgs_core::review_evidence::{ReviewKeys, review_keys};
use mgs_core::task_worktree::task_comparison_base_async;
use mgs_core::validate::sanitize_output;
use mgs_git::{
    compute_commit_content_tree_fingerprint, exec_git, has_merge_commits_between,
    is_ancestor_commit, is_excluded_git_path, resolve_git_commit_env_async,
    resolve_snapshot_parent_head, rev_parse_commit,
};
use mgs_protocol::{
    AgentAction, ChangedFile, MangosteenError, MangosteenErrorCode, MangosteenResult,
    OutputLanguage, ReviewEvidenceCoverage, ReviewReport, ReviewSnapshotInput, RunDispatchReason,
    RunReviewInput, RunStatus, TaskDiffStats, TaskState, TaskStatus,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio::process::Command as TokioCommand;

use crate::prompt::{BuiltPromptWithMetrics, ReviewPromptInput, build_review_prompt_with_metrics};

use super::review_retry::unavailable_review;
use super::types::hide_tokio_command_window;

const MAX_FILE: u64 = 8 * 1024 * 1024;
const MAX_TOTAL: u64 = 256 * 1024 * 1024;
const MAX_PATCH_BYTES: usize = 2 * 1024 * 1024;
const DIFF_CHUNK_MAX_PATHS: usize = 100;
const DIFF_CHUNK_MAX_ARGV_BYTES: usize = 32 * 1024;
const DIFF_CHUNK_TIMEOUT_MS: u64 = 30_000;
const FILTERED_SNAPSHOT_SUBJECT: &str = "Filtered review snapshot";

static SOURCE_HEAD_TRAILER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^Mangosteen-Source-Head:\s*([0-9a-f]{40,64})\s*$")
        .expect("valid source head trailer regex")
});

static HEX_OID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{40,64}$").expect("valid hex oid regex"));

static SHORT_HEX_OID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{7,64}$").expect("valid short hex oid regex"));

static HIDDEN_REVIEW_SEGMENT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:\.git|\.mangosteen|\.mgs-review|\.omp|node_modules|\.ssh|\.aws|\.config|\.docker|\.kube|\.git-credentials|\.yarnrc(?:\.yml)?|\.gnupg|\.codex|\.claude|\.gemini|\.opencode|\.gcp|\.azure|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|auth\.json|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:key|pem|p12|pfx|p8|jks|keystore))$",
    )
    .expect("valid hidden review segment regex")
});

static BINARY_PATCH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^(Binary files |GIT binary patch)").expect("binary re"));

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewMode {
    Direct,
    Pinned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewBlobEntry {
    pub mode: String,
    pub name: String,
    pub oid: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewManifestVersion {
    pub commit: String,
    pub code_tree_hash: String,
    pub baseline_head: String,
    pub tip: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewManifest {
    pub version: ReviewManifestVersion,
    pub files: Vec<ReviewBlobEntry>,
    pub diff: String,
    pub incremental: String,
    pub prompt: BuiltPromptWithMetrics,
}

#[derive(Debug, Clone)]
pub struct PreparedReview {
    pub mode: ReviewMode,
    /// `RunReviewInput` with `native_read_only` filled at launch time.
    pub input: RunReviewInput,
    pub commit: String,
    pub keys: ReviewKeys,
    pub diff: String,
    pub incremental: String,
    pub prompt: BuiltPromptWithMetrics,
    /// Populated only in pinned-copy mode (`MANGOSTEEN_REVIEW_PINNED_COPY=1` or legacy retry).
    pub manifest: Option<ReviewManifest>,
}

#[derive(Debug, Clone, Default)]
pub struct PrepareReviewOptions {
    pub budget_bytes: Option<usize>,
    pub output_language: Option<OutputLanguage>,
    pub user_focus: Option<String>,
    pub pinned_copy: Option<bool>,
}

pub fn is_pinned_review_copy_enabled() -> bool {
    let raw = std::env::var("MANGOSTEEN_REVIEW_PINNED_COPY").unwrap_or_default();
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes"
    )
}

fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

pub fn visible_review_path(name: &str) -> bool {
    if name
        .chars()
        .any(|c| c == '\\' || c == ':' || c == '\u{fffd}' || (c as u32) <= 0x1f)
    {
        return false;
    }
    name.split('/').all(|part| {
        !part.is_empty() && part != "." && part != ".." && !HIDDEN_REVIEW_SEGMENT_RE.is_match(part)
    })
}

async fn git_checked(
    root: &Path,
    args: &[&str],
    stdin: Option<&str>,
    env: Option<&HashMap<String, String>>,
    timeout_ms: Option<u64>,
) -> MangosteenResult<Vec<u8>> {
    let mut full_args = Vec::with_capacity(args.len() + 2);
    full_args.push("--no-replace-objects");
    full_args.push("--literal-pathspecs");
    full_args.extend_from_slice(args);
    let timeout = timeout_ms.unwrap_or(DIFF_CHUNK_TIMEOUT_MS);
    let res = exec_git(root, &full_args, timeout, stdin, env)
        .await
        .map_err(|_| unavailable_review::<()>().unwrap_err())?;
    if res.code != 0 {
        return unavailable_review();
    }
    Ok(res.stdout)
}

async fn list_files(
    root: &Path,
    commit: &str,
) -> MangosteenResult<(Vec<ReviewBlobEntry>, HashSet<String>)> {
    let raw = git_checked(
        root,
        &["ls-tree", "-r", "-z", "-l", commit],
        None,
        None,
        None,
    )
    .await?;
    let mut files = Vec::new();
    let mut excluded = HashSet::new();
    let mut total: u64 = 0;

    for row_bytes in raw.split(|&b| b == 0) {
        if row_bytes.is_empty() {
            continue;
        }
        let row = String::from_utf8_lossy(row_bytes);
        let Some((header, name)) = row.split_once('\t') else {
            continue;
        };
        let parts: Vec<&str> = header.split_whitespace().collect();
        if parts.len() < 4 {
            excluded.insert(name.to_string());
            continue;
        }
        let mode = parts[0];
        let kind = parts[1];
        let oid = parts[2];
        let size = parts[3].parse::<u64>().ok();
        let valid_mode = mode == "100644" || mode == "100755";
        let Some(size) = size else {
            excluded.insert(name.to_string());
            continue;
        };
        if kind != "blob"
            || !valid_mode
            || !visible_review_path(name)
            || size > MAX_FILE
            || total.saturating_add(size) > MAX_TOTAL
        {
            excluded.insert(name.to_string());
            continue;
        }
        files.push(ReviewBlobEntry {
            mode: mode.to_string(),
            name: name.to_string(),
            oid: oid.to_string(),
            size,
        });
        total += size;
    }
    Ok((files, excluded))
}

async fn filtered_commit(
    root: &Path,
    files: &[ReviewBlobEntry],
    source_head: Option<&str>,
) -> MangosteenResult<String> {
    let nonce = hex::encode(rand::random::<[u8; 6]>());
    let dir = std::env::temp_dir().join(format!("mgs-review-index-{nonce}"));
    fs::create_dir_all(&dir).map_err(|_| unavailable_review::<()>().unwrap_err())?;

    let result = async {
        let mut env = resolve_git_commit_env_async(root).await;
        env.insert(
            "GIT_INDEX_FILE".to_string(),
            dir.join("index").to_string_lossy().to_string(),
        );
        let mut index_buf = String::new();
        for f in files {
            index_buf.push_str(&format!("{} {}\t{}\0", f.mode, f.oid, f.name));
        }
        git_checked(
            root,
            &["update-index", "-z", "--index-info"],
            Some(index_buf.as_str()),
            Some(&env),
            None,
        )
        .await?;
        let tree_raw = git_checked(root, &["write-tree"], None, Some(&env), None).await?;
        let tree = String::from_utf8_lossy(&tree_raw).trim().to_string();
        let message = match source_head {
            Some(head) if HEX_OID_RE.is_match(head) => {
                format!("{FILTERED_SNAPSHOT_SUBJECT}\n\nMangosteen-Source-Head: {head}")
            }
            _ => FILTERED_SNAPSHOT_SUBJECT.to_string(),
        };
        let commit_raw = git_checked(
            root,
            &["commit-tree", &tree, "-m", &message],
            None,
            Some(&env),
            None,
        )
        .await?;
        Ok(String::from_utf8_lossy(&commit_raw).trim().to_string())
    }
    .await;

    let _ = fs::remove_dir_all(&dir);
    result
}

async fn resolve_review_source_head(root: &Path, commit_oid: &str) -> Option<String> {
    if commit_oid.is_empty() || !SHORT_HEX_OID_RE.is_match(commit_oid) {
        return None;
    }
    if let Ok(res) = exec_git(
        root,
        &["log", "-1", "--format=%B", commit_oid],
        10_000,
        None,
        None,
    )
    .await
        && res.code == 0
    {
        let body = String::from_utf8_lossy(&res.stdout);
        if body.starts_with(FILTERED_SNAPSHOT_SUBJECT) {
            if let Some(caps) = SOURCE_HEAD_TRAILER_RE.captures(&body) {
                return rev_parse_commit(root, &caps[1]).await;
            }
            return None;
        }
    }
    resolve_snapshot_parent_head(root, commit_oid)
        .await
        .ok()
        .flatten()
}

fn chunk_pathspecs(names: &[String]) -> Vec<Vec<String>> {
    let mut chunks = Vec::new();
    let mut current = Vec::new();
    let mut current_bytes = 0usize;
    for name in names {
        let bytes = name.len() + 1;
        if !current.is_empty()
            && (current.len() >= DIFF_CHUNK_MAX_PATHS
                || current_bytes + bytes > DIFF_CHUNK_MAX_ARGV_BYTES)
        {
            chunks.push(std::mem::take(&mut current));
            current_bytes = 0;
        }
        current.push(name.clone());
        current_bytes += bytes;
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

async fn stream_git_diff_chunk(
    root: &Path,
    args: &[String],
    remaining_bytes: usize,
) -> (Vec<u8>, bool, bool) {
    let mut cmd = TokioCommand::new("git");
    cmd.arg("-C")
        .arg(root)
        .arg("--no-replace-objects")
        .arg("--literal-pathspecs")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    hide_tokio_command_window(&mut cmd);
    let Ok(mut child) = cmd.spawn() else {
        return (Vec::new(), false, false);
    };
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill().await;
        return (Vec::new(), false, false);
    };

    let read_fut = async {
        let mut out = Vec::new();
        let mut capped = false;
        let mut buf = [0u8; 8192];
        loop {
            match stdout.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if out.len() + n > remaining_bytes {
                        let take = remaining_bytes.saturating_sub(out.len());
                        out.extend_from_slice(&buf[..take]);
                        capped = true;
                        let _ = child.kill().await;
                        break;
                    }
                    out.extend_from_slice(&buf[..n]);
                }
                Err(_) => {
                    let _ = child.kill().await;
                    return (out, capped, false);
                }
            }
        }
        let status = child.wait().await.ok();
        let ok = capped || status.is_some_and(|s| s.success());
        (out, capped, ok)
    };

    tokio::time::timeout(Duration::from_millis(DIFF_CHUNK_TIMEOUT_MS), read_fut)
        .await
        .unwrap_or_default()
}

struct ReviewDiffResult {
    names: Vec<String>,
    files: Vec<ChangedFile>,
    diff_stats: TaskDiffStats,
    text: String,
    partial: bool,
}

async fn compute_diff(
    root: &Path,
    from: &str,
    to: &str,
    excluded: &HashSet<String>,
    extra_excluded: &[String],
) -> MangosteenResult<ReviewDiffResult> {
    let base_args = [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-color",
    ];
    let mut ns_args = base_args.to_vec();
    ns_args.extend_from_slice(&["--name-status", "-z", from, to, "--"]);

    let mut numstat_args = vec!["--no-replace-objects", "--literal-pathspecs"];
    numstat_args.extend_from_slice(&base_args);
    numstat_args.extend_from_slice(&["--numstat", "-z", from, to, "--"]);

    let (ns_res, numstat_res) = tokio::join!(
        git_checked(root, &ns_args, None, None, Some(DIFF_CHUNK_TIMEOUT_MS)),
        exec_git(root, &numstat_args, DIFF_CHUNK_TIMEOUT_MS, None, None),
    );
    let name_status_raw = ns_res?;

    let mut status_by_path = HashMap::new();
    let mut changed = Vec::new();
    let ns_text = String::from_utf8_lossy(&name_status_raw);
    let ns_tokens: Vec<&str> = ns_text.split('\0').collect();
    let mut i = 0;
    while i + 1 < ns_tokens.len() {
        let raw_status = ns_tokens[i].trim();
        let file_path = ns_tokens[i + 1];
        i += 2;
        if raw_status.is_empty() || file_path.is_empty() {
            continue;
        }
        if is_excluded_git_path(file_path, extra_excluded) {
            continue;
        }
        status_by_path.insert(
            file_path.to_string(),
            raw_status.chars().next().unwrap_or('M').to_string(),
        );
        changed.push(file_path.to_string());
    }

    let mut numstat_by_path: HashMap<String, (Option<u64>, Option<u64>, bool)> = HashMap::new();
    if let Ok(nr) = numstat_res
        && nr.code == 0
    {
        let text = String::from_utf8_lossy(&nr.stdout);
        for row in text.split('\0') {
            if row.is_empty() {
                continue;
            }
            let Some((add_str, rest)) = row.split_once('\t') else {
                continue;
            };
            let Some((del_str, file_path)) = rest.split_once('\t') else {
                continue;
            };
            if file_path.is_empty() {
                continue;
            }
            if add_str == "-" || del_str == "-" {
                numstat_by_path.insert(file_path.to_string(), (None, None, true));
            } else {
                let additions = add_str.parse::<u64>().unwrap_or(0);
                let deletions = del_str.parse::<u64>().unwrap_or(0);
                numstat_by_path.insert(
                    file_path.to_string(),
                    (Some(additions), Some(deletions), false),
                );
            }
        }
    }

    let mut blocked = excluded.clone();
    for name in &changed {
        if visible_review_path(name) && !excluded.contains(name) {
            continue;
        }
        let mut cur = name.as_str();
        while !cur.is_empty() && cur != "." {
            blocked.insert(cur.to_string());
            match cur.rsplit_once('/') {
                Some((parent, _)) => cur = parent,
                None => break,
            }
        }
    }

    let names: Vec<String> = changed
        .iter()
        .filter(|name| !blocked.contains(*name))
        .cloned()
        .collect();
    let mut partial = names.len() != changed.len();

    let mut files = Vec::with_capacity(names.len());
    let mut total_additions = 0u64;
    let mut total_deletions = 0u64;
    for name in &names {
        let stat = numstat_by_path.get(name);
        if stat.is_some_and(|s| s.2) {
            partial = true;
        }
        let additions = stat.and_then(|s| s.0);
        let deletions = stat.and_then(|s| s.1);
        if let Some(a) = additions {
            total_additions += a;
        }
        if let Some(d) = deletions {
            total_deletions += d;
        }
        files.push(ChangedFile {
            path: name.clone(),
            status: status_by_path
                .get(name)
                .cloned()
                .unwrap_or_else(|| "M".to_string()),
            staged: false,
            unstaged: false,
            additions,
            deletions,
        });
    }
    let diff_stats = TaskDiffStats {
        additions: total_additions,
        deletions: total_deletions,
        files_changed: files.len() as u64,
    };

    let mut text = String::new();
    if !names.is_empty() {
        let chunks = chunk_pathspecs(&names);
        let mut collected = Vec::new();
        let budget_bytes = MAX_PATCH_BYTES + 1;
        for chunk in chunks {
            let remaining = budget_bytes.saturating_sub(collected.len());
            if remaining == 0 {
                partial = true;
                break;
            }
            let mut chunk_args: Vec<String> = base_args.iter().map(|s| (*s).to_string()).collect();
            chunk_args.push(from.to_string());
            chunk_args.push(to.to_string());
            chunk_args.push("--".to_string());
            chunk_args.extend(chunk);
            let (buf, capped, ok) = stream_git_diff_chunk(root, &chunk_args, remaining).await;
            if !buf.is_empty() {
                collected.extend_from_slice(&buf);
            }
            if !ok {
                partial = true;
            }
            if capped || collected.len() > MAX_PATCH_BYTES {
                partial = true;
                break;
            }
        }
        let raw = String::from_utf8_lossy(&collected);
        let cleaned = sanitize_output(&raw, MAX_PATCH_BYTES);
        text = cleaned.text;
        partial |= cleaned.truncated || BINARY_PATCH_RE.is_match(&raw);
    }

    Ok(ReviewDiffResult {
        names,
        files,
        diff_stats,
        text,
        partial,
    })
}

fn find_latest_full_review_for_scope<'a>(
    task: &'a TaskState,
    scope: &str,
    baseline_head: &str,
    tip: &str,
) -> Option<&'a ReviewReport> {
    let mut best: Option<&'a ReviewReport> = None;
    let candidates = task
        .messages
        .iter()
        .filter_map(|m| m.review_report.as_ref())
        .chain(task.latest_review.iter());
    for report in candidates {
        let Some(ev) = report.evidence.as_ref() else {
            continue;
        };
        if report.reviewed_commit.is_none() {
            continue;
        }
        if ev.coverage != ReviewEvidenceCoverage::Full
            || ev.scope != scope
            || ev.baseline_head != baseline_head
            || report.reviewed_base_branch_head.as_deref() != Some(tip)
        {
            continue;
        }
        let better = match best {
            None => true,
            Some(prev) => {
                let prev_ev = prev.evidence.as_ref().unwrap();
                ev.dispatch_seq > prev_ev.dispatch_seq
                    || (ev.dispatch_seq == prev_ev.dispatch_seq
                        && report.reviewed_at > prev.reviewed_at)
            }
        };
        if better {
            best = Some(report);
        }
    }
    best
}

pub fn prune_superseded_review_artifacts(
    base: &Path,
    task_id: &str,
    preserve_run_ids: Option<&HashSet<String>>,
) {
    let Ok(Some(state)) = read_task_state_or_null(base, task_id) else {
        return;
    };
    if state.status == TaskStatus::Closed {
        return;
    }

    let mut keep_ref_run_ids: HashSet<String> = preserve_run_ids.cloned().unwrap_or_default();
    let mut keep_manifest_run_ids: HashSet<String> = preserve_run_ids.cloned().unwrap_or_default();

    // 1. Keep any active running review runs.
    for run in &state.runs {
        if run.action == AgentAction::Review && run.status == RunStatus::Running {
            keep_ref_run_ids.insert(run.id.clone());
            keep_manifest_run_ids.insert(run.id.clone());
            if let Some(snap) = run
                .review_input
                .as_ref()
                .and_then(|ri| ri.snapshot.as_ref())
            {
                keep_ref_run_ids.insert(snap.run_id.clone());
                keep_manifest_run_ids.insert(snap.run_id.clone());
            }
        }
    }

    // 2. Keep the latest retryable failed review run.
    let last_non_aux = state
        .runs
        .iter()
        .rfind(|r| r.action != AgentAction::Summarize && r.action != AgentAction::Ask);
    if let Some(last) = last_non_aux
        && last.rewound != Some(true)
        && last.action == AgentAction::Review
        && last.status == RunStatus::Failed
        && last.dispatch_reason == Some(RunDispatchReason::SlashReview)
        && let Some(ri) = &last.review_input
        && !state.runs.iter().any(|r| {
            r.review_retry
                .as_ref()
                .is_some_and(|rr| rr.retry_of_run_id == last.id)
        })
    {
        keep_ref_run_ids.insert(last.id.clone());
        if let Some(snap) = &ri.snapshot {
            keep_manifest_run_ids.insert(last.id.clone());
            keep_ref_run_ids.insert(snap.run_id.clone());
            keep_manifest_run_ids.insert(snap.run_id.clone());
        }
    }

    // 3. Keep one Git ref for the latest full reviewed commit per scope.
    let mut latest_full_by_scope: HashMap<String, &ReviewReport> = HashMap::new();
    for report in state
        .messages
        .iter()
        .filter_map(|m| m.review_report.as_ref())
        .chain(state.latest_review.iter())
    {
        let Some(ev) = report.evidence.as_ref() else {
            continue;
        };
        if ev.coverage != ReviewEvidenceCoverage::Full || report.reviewed_commit.is_none() {
            continue;
        }
        let replace = match latest_full_by_scope.get(&ev.scope) {
            None => true,
            Some(prev) => ev.dispatch_seq > prev.evidence.as_ref().unwrap().dispatch_seq,
        };
        if replace {
            latest_full_by_scope.insert(ev.scope.clone(), report);
        }
    }
    for report in latest_full_by_scope.values() {
        let Some(commit) = report.reviewed_commit.as_deref() else {
            continue;
        };
        let msg_run_id = state
            .messages
            .iter()
            .find(|m| m.review_report.as_ref().map(|r| r.id.as_str()) == Some(report.id.as_str()))
            .and_then(|m| m.run_id.as_deref());
        let exact_run = msg_run_id.and_then(|rid| {
            state.runs.iter().find(|r| {
                r.id == rid
                    && r.review_input
                        .as_ref()
                        .and_then(|ri| ri.snapshot.as_ref())
                        .map(|s| s.commit.as_str())
                        == Some(commit)
            })
        });
        let matched_run = exact_run
            .or_else(|| {
                state.runs.iter().rev().find(|r| {
                    r.status == RunStatus::Succeeded
                        && r.review_input
                            .as_ref()
                            .and_then(|ri| ri.snapshot.as_ref())
                            .map(|s| s.commit.as_str())
                            == Some(commit)
                })
            })
            .or_else(|| {
                state.runs.iter().rev().find(|r| {
                    r.review_input
                        .as_ref()
                        .and_then(|ri| ri.snapshot.as_ref())
                        .map(|s| s.commit.as_str())
                        == Some(commit)
                })
            });
        if let Some(snap) = matched_run
            .and_then(|r| r.review_input.as_ref())
            .and_then(|ri| ri.snapshot.as_ref())
        {
            keep_ref_run_ids.insert(snap.run_id.clone());
        } else if let Some(rid) = msg_run_id {
            keep_ref_run_ids.insert(rid.to_string());
        }
    }

    let mut keep_refs = HashSet::new();
    for rid in &keep_ref_run_ids {
        if let Ok(ref_name) = review_ref_name(task_id, rid) {
            keep_refs.insert(ref_name);
        }
    }
    prune_task_review_refs(base, task_id, &keep_refs);

    if let Ok(runs_dir) = task_runs_dir(base, task_id)
        && runs_dir.exists()
        && let Ok(entries) = list_dir_safe(&runs_dir)
    {
        for entry in entries {
            if !entry.is_file || !entry.name.ends_with(".review.json") {
                continue;
            }
            let rid = &entry.name[..entry.name.len() - ".review.json".len()];
            if !keep_manifest_run_ids.contains(rid) {
                let _ = fs::remove_file(runs_dir.join(&entry.name));
            }
        }
    }
}

pub async fn prepare_review(
    base: &Path,
    code_root: &Path,
    task: &TaskState,
    run_id: &str,
    message_id: &str,
    options: &PrepareReviewOptions,
    retry: Option<&RunReviewInput>,
) -> MangosteenResult<PreparedReview> {
    let base_head = task_comparison_base_async(code_root, &task.worktree).await;
    let tip = resolve_base_branch_tip_async(
        base,
        task.worktree.base_branch.as_deref(),
        task.worktree.base_ref.as_deref(),
    )
    .await;
    let Some(tip) = tip else {
        if retry.is_some() {
            return unavailable_review();
        }
        let label = task
            .worktree
            .base_branch
            .as_deref()
            .or(task.worktree.base_ref.as_deref())
            .unwrap_or("基线分支");
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("无法解析审查基线分支（{label}），请确认该分支存在或更新任务基线后再发起审查"),
        ));
    };

    let runs_dir = task_runs_dir(base, &task.id)?;
    let use_pinned_copy = match retry {
        Some(r) => r.snapshot.is_some(),
        None => options
            .pinned_copy
            .unwrap_or_else(is_pinned_review_copy_enabled),
    };

    // 1. Pinned-copy retry.
    if let Some(retry_input) = retry
        && use_pinned_copy
    {
        let Some(pin) = retry_input.snapshot.as_ref() else {
            return unavailable_review();
        };
        let expected_baseline = base_head.as_deref().unwrap_or(tip.as_str());
        if retry_input.base_branch_head != tip || retry_input.baseline_head != expected_baseline {
            return unavailable_review();
        }
        let file = runs_dir.join(format!("{}.review.json", pin.run_id));
        let Ok(meta) = fs::symlink_metadata(&file) else {
            return unavailable_review();
        };
        if !meta.is_file() {
            return unavailable_review();
        }
        let raw = fs::read_to_string(&file).map_err(|_| unavailable_review::<()>().unwrap_err())?;
        if sha256_hex(raw.as_bytes()) != pin.manifest_hash {
            return unavailable_review();
        }
        let manifest: ReviewManifest =
            serde_json::from_str(&raw).map_err(|_| unavailable_review::<()>().unwrap_err())?;
        let v = &manifest.version;
        if v.commit != pin.commit
            || v.code_tree_hash != retry_input.code_tree_hash
            || v.baseline_head != retry_input.baseline_head
            || v.tip != tip
        {
            return unavailable_review();
        }
        if let Some(budget) = options.budget_bytes
            && manifest.prompt.prompt.len() > budget
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "原审查输入超过目标模型窗口，请选择更大窗口的模型",
            ));
        }
        return Ok(PreparedReview {
            mode: ReviewMode::Pinned,
            input: retry_input.clone(),
            commit: pin.commit.clone(),
            keys: ReviewKeys {
                requirements: pin.requirements.clone(),
                scope: pin.scope.clone(),
            },
            diff: manifest.diff.clone(),
            incremental: manifest.incremental.clone(),
            prompt: manifest.prompt.clone(),
            manifest: Some(manifest),
        });
    }

    // 2. Direct-mode retry pre-check.
    if let Some(retry_input) = retry
        && !use_pinned_copy
    {
        let expected_baseline = base_head.as_deref().unwrap_or(tip.as_str());
        if retry_input.base_branch_head != tip || retry_input.baseline_head != expected_baseline {
            return unavailable_review();
        }
    }

    let capture = capture_task_review_snapshot(
        base,
        &task.id,
        run_id,
        CaptureTaskReviewSnapshotOptions { defer_pin: true },
    )
    .await?;
    let (Some(ref_name), Some(commit)) = (capture.ref_name.clone(), capture.commit_oid.clone())
    else {
        return unavailable_review();
    };
    let manifest_path = runs_dir.join(format!("{run_id}.review.json"));

    let work_res = async {
        let baseline_head = base_head.clone().unwrap_or_else(|| tip.clone());
        if task_comparison_base_async(code_root, &task.worktree).await != base_head {
            if retry.is_some() {
                return unavailable_review();
            }
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                "捕获期间审查基线已变化，请重试",
            ));
        }
        let Ok(Some(code_tree_hash)) =
            compute_commit_content_tree_fingerprint(code_root, &commit).await
        else {
            return unavailable_review();
        };
        if let Some(retry_input) = retry
            && code_tree_hash != retry_input.code_tree_hash
        {
            return unavailable_review();
        }

        let top_res = exec_git(
            code_root,
            &["rev-parse", "--show-toplevel"],
            10_000,
            None,
            None,
        )
        .await
        .ok();
        let git_root = top_res
            .filter(|r| r.code == 0)
            .map(|r| String::from_utf8_lossy(&r.stdout).trim().to_string())
            .filter(|s| !s.is_empty())
            .and_then(|s| canonical_root(Path::new(&s)).ok())
            .unwrap_or_else(|| {
                canonical_root(code_root).unwrap_or_else(|_| code_root.to_path_buf())
            });
        let canonical_code_root =
            canonical_root(code_root).unwrap_or_else(|_| code_root.to_path_buf());
        let extra_excluded = if canonical_code_root != git_root {
            if let Ok(rel) = canonical_code_root.strip_prefix(&git_root) {
                let rel_str = rel
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/");
                if !rel_str.is_empty() && !rel_str.starts_with("..") {
                    vec![
                        format!("{rel_str}/.mangosteen"),
                        format!("{rel_str}/.omp/mangosteen"),
                    ]
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let keys = review_keys(task, options.user_focus.as_deref().unwrap_or(""));
        let prev_full = find_latest_full_review_for_scope(task, &keys.scope, &baseline_head, &tip);

        // Helper for incremental diff calculation shared by direct and pinned modes.
        let compute_incremental = |excluded: &HashSet<String>| {
            let git_root = git_root.clone();
            let baseline_head = baseline_head.clone();
            let commit = commit.clone();
            let curr_base_head = capture.base_head.clone();
            let prev_reviewed_commit = prev_full.and_then(|r| r.reviewed_commit.clone());
            let excluded = excluded.clone();
            let extra_excluded = extra_excluded.clone();
            async move {
                let Some(prev_commit) = prev_reviewed_commit else {
                    return (None, None);
                };
                let prev_base_head = resolve_review_source_head(&git_root, &prev_commit).await;
                let valid_ancestor = match (prev_base_head.as_deref(), curr_base_head.as_deref()) {
                    (Some(pb), Some(cb)) => is_ancestor_commit(&git_root, pb, cb).await,
                    _ => false,
                };
                let merged_upstream = match (
                    valid_ancestor,
                    prev_base_head.as_deref(),
                    curr_base_head.as_deref(),
                ) {
                    (true, Some(pb), Some(cb)) => {
                        has_merge_commits_between(&git_root, pb, cb).await
                    }
                    _ => true,
                };
                let baseline_still_precedes = if baseline_head.is_empty() {
                    true
                } else if let Some(pb) = prev_base_head.as_deref() {
                    is_ancestor_commit(&git_root, &baseline_head, pb).await
                } else {
                    false
                };
                if valid_ancestor && !merged_upstream && baseline_still_precedes {
                    let inc =
                        compute_diff(&git_root, &prev_commit, &commit, &excluded, &extra_excluded)
                            .await
                            .ok();
                    (Some(prev_commit), inc)
                } else {
                    (None, None)
                }
            }
        };

        // 3. Default lightweight zero-copy direct mode.
        if !use_pinned_copy {
            let excluded = HashSet::new();
            let full = compute_diff(
                &git_root,
                &baseline_head,
                &commit,
                &excluded,
                &extra_excluded,
            )
            .await?;
            let (previous_reviewed_commit, inc) = compute_incremental(&excluded).await;
            let prompt = build_review_prompt_with_metrics(&ReviewPromptInput {
                pinned_coverage: None,
                budget_bytes: options.budget_bytes,
                project_root: base,
                code_root,
                task,
                diff_text: &full.text,
                changed_files: &full.names,
                changed_file_details: Some(&full.files),
                diff_stats: Some(full.diff_stats),
                previous_review: prev_full,
                baseline_head: Some(&baseline_head),
                code_tree_hash: Some(&code_tree_hash),
                incremental_diff_text: inc.as_ref().map(|d| d.text.as_str()),
                incremental_files: inc.as_ref().map(|d| d.names.as_slice()),
                incremental_diff_truncated: inc.as_ref().map(|d| d.partial),
                previous_reviewed_commit: previous_reviewed_commit.as_deref(),
                user_focus: options.user_focus.as_deref(),
                output_language: options.output_language,
            });
            git_checked(
                code_root,
                &["update-ref", &ref_name, &commit],
                None,
                None,
                None,
            )
            .await?;
            let input = match retry {
                Some(r) => RunReviewInput {
                    source_message_id: r.source_message_id.clone(),
                    baseline_head: r.baseline_head.clone(),
                    code_tree_hash: r.code_tree_hash.clone(),
                    base_branch_head: r.base_branch_head.clone(),
                    native_read_only: false,
                    snapshot: None,
                },
                None => RunReviewInput {
                    source_message_id: message_id.to_string(),
                    baseline_head: baseline_head.clone(),
                    code_tree_hash: code_tree_hash.clone(),
                    base_branch_head: tip.clone(),
                    native_read_only: false,
                    snapshot: None,
                },
            };
            return Ok(PreparedReview {
                mode: ReviewMode::Direct,
                input,
                commit,
                keys,
                diff: full.text,
                incremental: inc.map(|d| d.text).unwrap_or_default(),
                prompt,
                manifest: None,
            });
        }

        // 4. Opt-in pinned-copy mode (`MANGOSTEEN_REVIEW_PINNED_COPY=1`).
        let (files, excluded) = list_files(&git_root, &commit).await?;
        let full = compute_diff(
            &git_root,
            &baseline_head,
            &commit,
            &excluded,
            &extra_excluded,
        )
        .await?;
        let (previous_reviewed_commit, inc) = compute_incremental(&excluded).await;
        let coverage = if full.partial {
            ReviewEvidenceCoverage::Partial
        } else {
            ReviewEvidenceCoverage::Full
        };
        let dot_path = Path::new(".");
        let prompt = build_review_prompt_with_metrics(&ReviewPromptInput {
            pinned_coverage: Some(coverage),
            budget_bytes: options.budget_bytes,
            project_root: base,
            code_root: dot_path,
            task,
            diff_text: &full.text,
            changed_files: &full.names,
            changed_file_details: Some(&full.files),
            diff_stats: Some(full.diff_stats),
            previous_review: prev_full,
            baseline_head: Some(&baseline_head),
            code_tree_hash: Some(&code_tree_hash),
            incremental_diff_text: inc.as_ref().map(|d| d.text.as_str()),
            incremental_files: inc.as_ref().map(|d| d.names.as_slice()),
            incremental_diff_truncated: inc.as_ref().map(|d| d.partial),
            previous_reviewed_commit: previous_reviewed_commit.as_deref(),
            user_focus: options.user_focus.as_deref(),
            output_language: options.output_language,
        });
        let pinned = if !excluded.is_empty() {
            filtered_commit(&git_root, &files, capture.base_head.as_deref()).await?
        } else {
            commit.clone()
        };
        git_checked(
            code_root,
            &["update-ref", &ref_name, &pinned],
            None,
            None,
            None,
        )
        .await?;
        let manifest = ReviewManifest {
            version: ReviewManifestVersion {
                commit: pinned.clone(),
                code_tree_hash: code_tree_hash.clone(),
                baseline_head: baseline_head.clone(),
                tip: tip.clone(),
            },
            files,
            diff: full.text.clone(),
            incremental: inc.as_ref().map(|d| d.text.clone()).unwrap_or_default(),
            prompt: prompt.clone(),
        };
        let raw = serde_json::to_string(&manifest).map_err(|e| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("序列化审查清单失败：{e}"),
            )
        })?;
        atomic_write_file(&manifest_path, &raw, AtomicWriteOptions::default())?;
        let manifest_hash = sha256_hex(raw.as_bytes());
        let input = RunReviewInput {
            source_message_id: message_id.to_string(),
            baseline_head,
            code_tree_hash,
            base_branch_head: tip,
            native_read_only: false,
            snapshot: Some(ReviewSnapshotInput {
                run_id: run_id.to_string(),
                commit: pinned.clone(),
                manifest_hash,
                requirements: keys.requirements.clone(),
                scope: keys.scope.clone(),
                coverage,
            }),
        };
        Ok(PreparedReview {
            mode: ReviewMode::Pinned,
            input,
            commit: pinned,
            keys,
            diff: full.text,
            incremental: inc.map(|d| d.text).unwrap_or_default(),
            prompt,
            manifest: Some(manifest),
        })
    }
    .await;

    if work_res.is_err() {
        delete_worktree_snapshot_ref(code_root, &ref_name);
        if use_pinned_copy {
            let _ = fs::remove_file(&manifest_path);
        }
    }
    work_res
}

pub struct MaterializedReview {
    pub cwd: PathBuf,
    hashes: HashMap<String, String>,
    disposed: std::sync::atomic::AtomicBool,
}

impl MaterializedReview {
    pub fn dispose(&self) {
        if self
            .disposed
            .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            return;
        }
        let _ = fs::remove_dir_all(&self.cwd);
    }

    pub fn intact(&self) -> bool {
        fn collect_files(dir: &Path, count: &mut usize) -> bool {
            let Ok(entries) = fs::read_dir(dir) else {
                return false;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    return false;
                };
                if meta.is_dir() {
                    if !collect_files(&path, count) {
                        return false;
                    }
                } else {
                    *count += 1;
                }
            }
            true
        }

        let mut file_count = 0usize;
        if !collect_files(&self.cwd, &mut file_count) {
            return false;
        }
        if file_count != self.hashes.len() {
            return false;
        }
        for (name, expected_hash) in &self.hashes {
            // Verify every path segment under `self.cwd` is a non-symlink without using raw canonicalize.
            let mut cur = self.cwd.clone();
            let segments: Vec<&str> = name.split('/').collect();
            for (idx, seg) in segments.iter().enumerate() {
                cur.push(seg);
                let Ok(meta) = fs::symlink_metadata(&cur) else {
                    return false;
                };
                if meta.file_type().is_symlink() {
                    return false;
                }
                if idx + 1 == segments.len() {
                    if !meta.is_file() {
                        return false;
                    }
                } else if !meta.is_dir() {
                    return false;
                }
            }
            let Ok(bytes) = fs::read(&cur) else {
                return false;
            };
            if sha256_hex(&bytes) != *expected_hash {
                return false;
            }
        }
        true
    }
}

impl Drop for MaterializedReview {
    fn drop(&mut self) {
        self.dispose();
    }
}

pub async fn materialize_review(
    code_root: &Path,
    task_id: &str,
    review: &PreparedReview,
) -> MangosteenResult<MaterializedReview> {
    let (Some(manifest), Some(pin)) = (review.manifest.as_ref(), review.input.snapshot.as_ref())
    else {
        return unavailable_review();
    };
    let top_res = exec_git(
        code_root,
        &["rev-parse", "--show-toplevel"],
        10_000,
        None,
        None,
    )
    .await
    .ok();
    let git_root = top_res
        .filter(|r| r.code == 0)
        .map(|r| String::from_utf8_lossy(&r.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .and_then(|s| canonical_root(Path::new(&s)).ok())
        .unwrap_or_else(|| canonical_root(code_root).unwrap_or_else(|_| code_root.to_path_buf()));

    let ref_name = review_ref_name(task_id, &pin.run_id)?;
    if rev_parse_commit(&git_root, &ref_name).await.as_deref() != Some(pin.commit.as_str()) {
        return unavailable_review();
    }

    let nonce = hex::encode(rand::random::<[u8; 6]>());
    let raw_cwd = std::env::temp_dir().join(format!("mgs-review-{nonce}"));
    fs::create_dir_all(&raw_cwd).map_err(|_| unavailable_review::<()>().unwrap_err())?;
    let cwd = canonical_root(&raw_cwd).unwrap_or(raw_cwd);

    let mut hashes = HashMap::new();
    let res: MangosteenResult<()> = async {
        let mut put = |name: &str, data: &[u8]| -> MangosteenResult<()> {
            let target = cwd.join(name);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|_| unavailable_review::<()>().unwrap_err())?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
                }
            }
            use std::io::Write;
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
                .map_err(|_| unavailable_review::<()>().unwrap_err())?;
            file.write_all(data)
                .map_err(|_| unavailable_review::<()>().unwrap_err())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o400));
            }
            hashes.insert(name.to_string(), sha256_hex(data));
            Ok(())
        };

        let files = &manifest.files;
        let (allowed_files, allowed_excluded) = list_files(&git_root, &pin.commit).await?;
        if !allowed_excluded.is_empty() || allowed_files != *files {
            return unavailable_review();
        }

        let mut i = 0usize;
        while i < files.len() {
            let mut bytes = 0u64;
            let start = i;
            while i < files.len()
                && bytes.saturating_add(files[i].size) < 12 * 1024 * 1024
                && i - start < 1024
            {
                bytes += files[i].size;
                i += 1;
            }
            if i == start {
                return unavailable_review();
            }
            let batch = &files[start..i];
            let mut stdin = String::new();
            for f in batch {
                stdin.push_str(&f.oid);
                stdin.push('\n');
            }
            let blobs = git_checked(
                &git_root,
                &["cat-file", "--batch"],
                Some(stdin.as_str()),
                None,
                None,
            )
            .await?;
            let mut offset = 0usize;
            for file in batch {
                let Some(rel_nl) = blobs[offset..].iter().position(|&b| b == b'\n') else {
                    return unavailable_review();
                };
                let end = offset + rel_nl;
                let header = String::from_utf8_lossy(&blobs[offset..end]);
                let expected = format!("{} blob {}", file.oid, file.size);
                if !visible_review_path(&file.name) || header != expected {
                    return unavailable_review();
                }
                let data_start = end + 1;
                let data_end = data_start + file.size as usize;
                if data_end > blobs.len() {
                    return unavailable_review();
                }
                put(&file.name, &blobs[data_start..data_end])?;
                offset = data_end + 1;
            }
        }
        put(".mgs-review/changes.patch", manifest.diff.as_bytes())?;
        if !manifest.incremental.is_empty() {
            put(
                ".mgs-review/incremental.patch",
                manifest.incremental.as_bytes(),
            )?;
        }
        Ok(())
    }
    .await;

    if let Err(err) = res {
        let _ = fs::remove_dir_all(&cwd);
        return Err(err);
    }

    Ok(MaterializedReview {
        cwd,
        hashes,
        disposed: std::sync::atomic::AtomicBool::new(false),
    })
}
