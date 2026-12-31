//! Project check command execution, global concurrency queueing, bounded log persistence,
//! passive verification claiming, and check reuse signals.
//!
//! Mirrors `src/core/task_checks.ts`.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs;
use std::future::Future;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mgs_git::{SnapshotOptions, observe_git_snapshot};
use mgs_protocol::{
    CheckOutcome, MAX_CHECK_LOG_BYTES, MangosteenError, MangosteenErrorCode, MangosteenResult,
    ProjectCheckCommand, ProjectShellPreference, TaskCheckResult, TaskChecksSnapshot,
    TaskDiffStats, TaskMessageRole,
};
use regex::Regex;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command as TokioCommand;
use tokio::sync::{oneshot, watch};
use uuid::Uuid;

use crate::code_lock::{CodeRootLockMode, CodeRootLockOwner, with_code_root_lock};
use crate::fs::{AtomicWriteOptions, atomic_write_file, canonical_root};
use crate::general_workspace::is_general_workspace_meta;
use crate::process_tree::{
    KillProcessTreeOptions, configure_tokio_process_group, kill_tokio_child_process_tree,
};
use crate::shell::{ShellResolveDeps, resolve_execution_shell};
use crate::task_engine::{
    AppendTaskMessageInput, EnvSanitizePurpose, SanitizeEnvOptions, append_task_message,
    build_sanitized_child_env, record_task_checks,
};
use crate::task_store::{read_project_meta, read_task_state, task_checks_dir};
use crate::task_worktree::{
    InspectTaskWorktreeOptions, ResolveTaskCodeRootOptions, inspect_task_worktree,
    resolve_base_branch_tip_async, resolve_task_code_root,
};
use crate::validate::sanitize_output;

pub const DEFAULT_CHECK_TIMEOUT_MS: u64 = 5 * 60_000;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskCheckStartInfo {
    pub id: String,
    pub name: String,
    pub command: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReusableCheckResult {
    pub code_tree_hash: String,
    /// Base branch tip commit hash captured when the agent ran this check (required for OCC-safe reuse).
    pub base_branch_head: Option<String>,
    /// Exact configured command string that actually ran (prevents crediting a pass after command edits).
    pub command: Option<String>,
    pub duration_ms: u64,
    pub output: String,
    pub ran_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct ClaimVerifiedTaskChecksOptions {
    pub code_tree_hash: Option<String>,
    pub base_branch_head: Option<String>,
    pub changed_files: Option<Vec<String>>,
    pub diff_stats: Option<TaskDiffStats>,
}

pub type OnCheckStartFn = Arc<dyn Fn(TaskCheckStartInfo) + Send + Sync>;

#[derive(Clone, Default)]
pub struct RunTaskChecksOptions {
    pub check_ids: Option<Vec<String>>,
    pub post_system_message: bool,
    /// Force fresh execution of every selected command even if an identical passing result exists on the current codeTreeHash.
    pub force_fresh: bool,
    /// Optional per-command timeout override in milliseconds (defaults to `DEFAULT_CHECK_TIMEOUT_MS`).
    pub timeout_ms: Option<u64>,
    pub on_check_start: Option<OnCheckStartFn>,
    /// Abort signal (`true` means cancelled).
    pub signal: Option<watch::Receiver<bool>>,
    /// Optional check results verified during the coding run, reused ONLY when codeTreeHash matches identically.
    pub reusable_results: Option<HashMap<String, ReusableCheckResult>>,
}

// ---------------------------------------------------------------------------
// Internal time, ID, and preview helpers
// ---------------------------------------------------------------------------

fn now_millis_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn random_hex_4_bytes() -> String {
    let u = Uuid::new_v4();
    hex::encode(&u.as_bytes()[..4])
}

fn lock_owner(kind: &str, task_id: &str) -> CodeRootLockOwner {
    CodeRootLockOwner {
        kind: kind.to_string(),
        task_id: Some(task_id.to_string()),
        run_id: None,
    }
}

fn format_check_preview(sanitized: &str) -> String {
    let char_count = sanitized.chars().count();
    if char_count > 2000 {
        let head: String = sanitized.chars().take(600).collect();
        let tail: String = sanitized.chars().skip(char_count - 1200).collect();
        format!("{head}\n…\n{tail}")
    } else {
        sanitized.to_string()
    }
}

fn is_aborted(signal: Option<&watch::Receiver<bool>>) -> bool {
    signal.is_some_and(|rx| *rx.borrow())
}

async fn wait_for_abort(signal: &mut Option<watch::Receiver<bool>>) {
    match signal {
        Some(rx) => {
            if *rx.borrow() {
                return;
            }
            let _ = rx.wait_for(|v| *v).await;
        }
        None => std::future::pending::<()>().await,
    }
}

// ---------------------------------------------------------------------------
// Global check concurrency semaphore (mirrors `withGlobalCheckSlot`)
// ---------------------------------------------------------------------------

pub fn resolve_max_concurrent_checks() -> usize {
    let Ok(raw_str) = std::env::var("MANGOSTEEN_CHECK_CONCURRENCY") else {
        return 2;
    };
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return 2;
    }
    if let Ok(raw) = trimmed.parse::<f64>()
        && raw.is_finite()
        && raw >= 1.0
    {
        return raw.floor() as usize;
    }
    2
}

struct CheckWaiter {
    id: u64,
    tx: Option<oneshot::Sender<bool>>,
}

struct GlobalCheckSlotState {
    active: usize,
    next_waiter_id: u64,
    waiters: VecDeque<CheckWaiter>,
}

fn global_check_slots() -> &'static Mutex<GlobalCheckSlotState> {
    static SLOTS: OnceLock<Mutex<GlobalCheckSlotState>> = OnceLock::new();
    SLOTS.get_or_init(|| {
        Mutex::new(GlobalCheckSlotState {
            active: 0,
            next_waiter_id: 1,
            waiters: VecDeque::new(),
        })
    })
}

fn wake_next_check_waiter_locked(state: &mut GlobalCheckSlotState) {
    if state.active >= resolve_max_concurrent_checks() {
        return;
    }
    while let Some(mut waiter) = state.waiters.pop_front() {
        if let Some(tx) = waiter.tx.take()
            && tx.send(true).is_ok()
        {
            break;
        }
    }
}

struct CheckSlotGuard;

impl Drop for CheckSlotGuard {
    fn drop(&mut self) {
        let mut state = global_check_slots()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        state.active = state.active.saturating_sub(1);
        wake_next_check_waiter_locked(&mut state);
    }
}

async fn with_global_check_slot<T, F, Fut>(
    on_wait: Option<&(dyn Fn() + Send + Sync)>,
    signal: Option<watch::Receiver<bool>>,
    f: F,
) -> MangosteenResult<Option<T>>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = MangosteenResult<T>>,
{
    if is_aborted(signal.as_ref()) {
        return Ok(None);
    }

    let mut notified_wait = false;
    let mut requeue_front = false;

    loop {
        let wait_rx = {
            let mut state = global_check_slots()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let limit = resolve_max_concurrent_checks();
            if state.active < limit {
                state.active += 1;
                if state.active < limit {
                    wake_next_check_waiter_locked(&mut state);
                }
                None
            } else {
                let id = state.next_waiter_id;
                state.next_waiter_id = state.next_waiter_id.wrapping_add(1);
                let (tx, rx) = oneshot::channel();
                let waiter = CheckWaiter { id, tx: Some(tx) };
                if requeue_front {
                    state.waiters.push_front(waiter);
                } else {
                    state.waiters.push_back(waiter);
                }
                Some((id, rx))
            }
        };

        let Some((waiter_id, mut rx)) = wait_rx else {
            break;
        };

        if !notified_wait {
            notified_wait = true;
            if let Some(cb) = on_wait {
                cb();
            }
        }

        let mut sig_clone = signal.clone();
        let acquired = tokio::select! {
            biased;
            _ = wait_for_abort(&mut sig_clone) => {
                // Remove waiter from queue if still queued; if already popped/woken, wake the next waiter.
                let mut state = global_check_slots()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let prev_len = state.waiters.len();
                state.waiters.retain(|w| w.id != waiter_id);
                let was_still_queued = state.waiters.len() < prev_len;
                if !was_still_queued {
                    wake_next_check_waiter_locked(&mut state);
                }
                false
            }
            res = &mut rx => {
                matches!(res, Ok(true))
            }
        };

        if !acquired || is_aborted(signal.as_ref()) {
            if acquired {
                let mut state = global_check_slots()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                wake_next_check_waiter_locked(&mut state);
            }
            return Ok(None);
        }
        requeue_front = true;
    }

    let _guard = CheckSlotGuard;
    let out = f().await?;
    Ok(Some(out))
}

// ---------------------------------------------------------------------------
// Glob matching (mirrors `matchesCheckPathPatterns` / `Bun.Glob`)
// ---------------------------------------------------------------------------

fn glob_to_regex(raw_pattern: &str) -> Option<Regex> {
    let normalized = raw_pattern.replace('\\', "/");
    let normalized = normalized.strip_prefix("./").unwrap_or(&normalized);
    let pattern = if normalized.ends_with('/') {
        format!("{normalized}**")
    } else {
        normalized.to_string()
    };

    let chars: Vec<char> = pattern.chars().collect();
    let len = chars.len();
    let mut out = String::with_capacity(pattern.len() * 2 + 4);
    out.push('^');

    let mut i = 0;
    let mut brace_depth: usize = 0;

    while i < len {
        match chars[i] {
            '\\' => {
                i += 1;
                if i < len {
                    out.push_str(&regex::escape(&chars[i].to_string()));
                    i += 1;
                } else {
                    out.push_str("\\\\");
                }
            }
            '*' => {
                if i + 1 < len && chars[i + 1] == '*' {
                    // Collapse consecutive `*` beyond two.
                    let mut j = i + 2;
                    while j < len && chars[j] == '*' {
                        j += 1;
                    }
                    let prev_is_slash_or_start = i == 0 || chars[i - 1] == '/';
                    let next_is_slash = j < len && chars[j] == '/';
                    if prev_is_slash_or_start && next_is_slash {
                        // `**/` matches zero or more path segments.
                        out.push_str("(?:.*/)?");
                        i = j + 1;
                    } else {
                        out.push_str(".*");
                        i = j;
                    }
                } else {
                    out.push_str("[^/]*");
                    i += 1;
                }
            }
            '?' => {
                out.push_str("[^/]");
                i += 1;
            }
            '[' => {
                // Parse character class `[...]` until unescaped `]`.
                let mut j = i + 1;
                let mut negated = false;
                if j < len && (chars[j] == '!' || chars[j] == '^') {
                    negated = true;
                    j += 1;
                }
                if j < len && chars[j] == ']' {
                    j += 1;
                }
                while j < len && chars[j] != ']' {
                    if chars[j] == '\\' && j + 1 < len {
                        j += 2;
                    } else {
                        j += 1;
                    }
                }
                if j < len && chars[j] == ']' {
                    out.push('[');
                    if negated {
                        out.push('^');
                    }
                    let start = i + 1 + usize::from(negated);
                    for &c in &chars[start..j] {
                        if c == '\\' {
                            out.push_str("\\\\");
                        } else {
                            out.push(c);
                        }
                    }
                    out.push(']');
                    i = j + 1;
                } else {
                    out.push_str("\\[");
                    i += 1;
                }
            }
            '{' => {
                brace_depth += 1;
                out.push_str("(?:");
                i += 1;
            }
            '}' if brace_depth > 0 => {
                brace_depth -= 1;
                out.push(')');
                i += 1;
            }
            ',' if brace_depth > 0 => {
                out.push('|');
                i += 1;
            }
            c => {
                out.push_str(&regex::escape(&c.to_string()));
                i += 1;
            }
        }
    }

    while brace_depth > 0 {
        out.push(')');
        brace_depth -= 1;
    }
    out.push('$');
    Regex::new(&out).ok()
}

/// Returns `true` if any changed relative path matches any configured glob pattern.
/// Returns `true` when `patterns` has no non-empty entries, and `false` when `changed_files` is empty
/// while at least one pattern is configured.
pub fn matches_check_path_patterns(changed_files: &[String], patterns: &[String]) -> bool {
    let cleaned: Vec<&str> = patterns
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .collect();
    if cleaned.is_empty() {
        return true;
    }
    if changed_files.is_empty() {
        return false;
    }
    let globs: Vec<Regex> = cleaned.iter().filter_map(|p| glob_to_regex(p)).collect();
    changed_files.iter().any(|file| {
        let normalized = file.replace('\\', "/");
        let normalized = normalized.strip_prefix("./").unwrap_or(&normalized);
        globs.iter().any(|re| re.is_match(normalized))
    })
}

// ---------------------------------------------------------------------------
// Subprocess execution (mirrors `execCheckCommand`)
// ---------------------------------------------------------------------------

struct CheckExecResult {
    exit_code: Option<i32>,
    timed_out: bool,
    cancelled: bool,
    duration_ms: u64,
    raw_output: String,
}

async fn drain_into_shared_buffer<R: AsyncRead + Unpin>(
    mut reader: R,
    shared: Arc<Mutex<Vec<u8>>>,
    max_bytes: usize,
) {
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
                if guard.len() < max_bytes {
                    let take = n.min(max_bytes - guard.len());
                    guard.extend_from_slice(&chunk[..take]);
                }
            }
        }
    }
}

async fn exec_check_command(
    cwd: &Path,
    command: &str,
    timeout_ms: u64,
    mut signal: Option<watch::Receiver<bool>>,
    shell_preference: Option<ProjectShellPreference>,
) -> CheckExecResult {
    if is_aborted(signal.as_ref()) {
        return CheckExecResult {
            exit_code: None,
            timed_out: false,
            cancelled: true,
            duration_ms: 0,
            raw_output: "已手动停止检查".to_string(),
        };
    }

    let started = Instant::now();
    let mut overrides = BTreeMap::new();
    let ci_val = std::env::var("CI").unwrap_or_else(|_| "1".to_string());
    overrides.insert("CI".to_string(), Some(ci_val));
    overrides.insert("FORCE_COLOR".to_string(), Some("0".to_string()));
    let child_env = build_sanitized_child_env(&SanitizeEnvOptions {
        purpose: EnvSanitizePurpose::Check,
        harness: None,
        base_env: None,
        overrides: Some(overrides),
        platform: None,
    });
    let shell = resolve_execution_shell(command, shell_preference, &ShellResolveDeps::default());

    let mut cmd = TokioCommand::new(&shell.command);
    cmd.args(&shell.args)
        .current_dir(cwd)
        .env_clear()
        .envs(&child_env)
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
            let cancelled = is_aborted(signal.as_ref());
            return CheckExecResult {
                exit_code: if cancelled { None } else { Some(127) },
                timed_out: false,
                cancelled,
                duration_ms: started.elapsed().as_millis() as u64,
                raw_output: if cancelled {
                    "已手动停止检查".to_string()
                } else {
                    err.to_string()
                },
            };
        }
    };

    let shared_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let cap = MAX_CHECK_LOG_BYTES * 2;
    let out_task = child.stdout.take().map(|stdout| {
        let buf = Arc::clone(&shared_buf);
        tokio::spawn(async move { drain_into_shared_buffer(stdout, buf, cap).await })
    });
    let err_task = child.stderr.take().map(|stderr| {
        let buf = Arc::clone(&shared_buf);
        tokio::spawn(async move { drain_into_shared_buffer(stderr, buf, cap).await })
    });

    let mut timed_out = false;
    let mut cancelled = false;
    let mut exit_code: Option<i32> = None;

    let timeout_sleep = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(timeout_sleep);

    tokio::select! {
        biased;
        _ = wait_for_abort(&mut signal) => {
            cancelled = true;
            kill_tokio_child_process_tree(
                &mut child,
                KillProcessTreeOptions {
                    grace_ms: 1_000,
                    ..Default::default()
                },
            )
            .await;
        }
        _ = &mut timeout_sleep => {
            timed_out = true;
            kill_tokio_child_process_tree(
                &mut child,
                KillProcessTreeOptions {
                    grace_ms: 1_000,
                    ..Default::default()
                },
            )
            .await;
        }
        wait_res = child.wait() => {
            match wait_res {
                Ok(status) => {
                    exit_code = status.code();
                }
                Err(err) => {
                    if let Some(t) = out_task {
                        t.abort();
                    }
                    if let Some(t) = err_task {
                        t.abort();
                    }
                    return CheckExecResult {
                        exit_code: Some(127),
                        timed_out: false,
                        cancelled: false,
                        duration_ms: started.elapsed().as_millis() as u64,
                        raw_output: err.to_string(),
                    };
                }
            }
        }
    }

    if let Some(t) = out_task {
        let _ = tokio::time::timeout(Duration::from_millis(500), t).await;
    }
    if let Some(t) = err_task {
        let _ = tokio::time::timeout(Duration::from_millis(500), t).await;
    }

    let output = {
        let guard = shared_buf.lock().unwrap_or_else(|e| e.into_inner());
        String::from_utf8_lossy(&guard).into_owned()
    };
    let raw_output = if cancelled && output.trim().is_empty() {
        "已手动停止检查".to_string()
    } else {
        output
    };

    CheckExecResult {
        exit_code: if cancelled { None } else { exit_code },
        timed_out,
        cancelled,
        duration_ms: started.elapsed().as_millis() as u64,
        raw_output,
    }
}

// ---------------------------------------------------------------------------
// Reuse & snapshot helpers
// ---------------------------------------------------------------------------

fn can_reuse_verified_check(
    reused: Option<&ReusableCheckResult>,
    current_tree_hash: Option<&str>,
    current_base_branch_head: Option<&str>,
    expected_command: Option<&str>,
) -> bool {
    let (Some(reused), Some(tree_hash)) = (reused, current_tree_hash) else {
        return false;
    };
    if tree_hash.is_empty() || reused.code_tree_hash != tree_hash {
        return false;
    }
    if let (Some(expected), Some(actual)) = (expected_command, reused.command.as_deref())
        && actual.trim() != expected.trim()
    {
        return false;
    }
    if let Some(base_head) = current_base_branch_head
        && !base_head.is_empty()
    {
        return reused.base_branch_head.as_deref() == Some(base_head);
    }
    true
}

fn read_prior_check_log(checks_dir: &Path, prior: &TaskCheckResult) -> String {
    let log_file = checks_dir.join(format!("{}.log", prior.id));
    if let Ok(content) = fs::read_to_string(&log_file) {
        return content;
    }
    prior.output_preview.clone()
}

fn collect_existing_snapshot_reusable_checks(
    latest_checks: Option<&TaskChecksSnapshot>,
    commands: &[ProjectCheckCommand],
    checks_dir: &Path,
    expected_tree_hash: Option<&str>,
    expected_base_branch_head: Option<&str>,
) -> HashMap<String, ReusableCheckResult> {
    let mut map = HashMap::new();
    let (Some(latest), Some(tree_hash)) = (latest_checks, expected_tree_hash) else {
        return map;
    };
    if tree_hash.is_empty() || latest.code_tree_hash.as_deref() != Some(tree_hash) {
        return map;
    }
    if let Some(base_head) = expected_base_branch_head
        && !base_head.is_empty()
        && latest.base_branch_head.as_deref() != Some(base_head)
    {
        return map;
    }
    let cmd_by_id: HashMap<&str, &str> = commands
        .iter()
        .map(|c| (c.id.as_str(), c.command.trim()))
        .collect();
    for r in &latest.results {
        if !r.passed
            || r.skipped == Some(true)
            || r.cancelled == Some(true)
            || r.outcome == Some(CheckOutcome::Cancelled)
        {
            continue;
        }
        let Some(&configured_cmd) = cmd_by_id.get(r.check_id.as_str()) else {
            continue;
        };
        if configured_cmd != r.command.trim() {
            continue;
        }
        map.insert(
            r.check_id.clone(),
            ReusableCheckResult {
                code_tree_hash: tree_hash.to_string(),
                base_branch_head: latest.base_branch_head.clone(),
                command: Some(r.command.trim().to_string()),
                duration_ms: r.duration_ms,
                output: read_prior_check_log(checks_dir, r),
                ran_at: r.ran_at,
            },
        );
    }
    map
}

fn collect_existing_snapshot_failures(
    latest_checks: Option<&TaskChecksSnapshot>,
    commands: &[ProjectCheckCommand],
    expected_tree_hash: Option<&str>,
    expected_base_branch_head: Option<&str>,
) -> HashMap<String, TaskCheckResult> {
    let mut map = HashMap::new();
    let (Some(latest), Some(tree_hash)) = (latest_checks, expected_tree_hash) else {
        return map;
    };
    if tree_hash.is_empty() || latest.code_tree_hash.as_deref() != Some(tree_hash) {
        return map;
    }
    if let Some(base_head) = expected_base_branch_head
        && !base_head.is_empty()
        && latest.base_branch_head.as_deref() != Some(base_head)
    {
        return map;
    }
    let cmd_by_id: HashMap<&str, &str> = commands
        .iter()
        .map(|c| (c.id.as_str(), c.command.trim()))
        .collect();
    for r in &latest.results {
        if r.passed
            || r.skipped == Some(true)
            || r.cancelled == Some(true)
            || r.outcome == Some(CheckOutcome::Cancelled)
        {
            continue;
        }
        let Some(&configured_cmd) = cmd_by_id.get(r.check_id.as_str()) else {
            continue;
        };
        if configured_cmd != r.command.trim() {
            continue;
        }
        map.insert(r.check_id.clone(), r.clone());
    }
    map
}

fn write_check_log(checks_dir: &Path, result_id: &str, content: &str) -> MangosteenResult<()> {
    atomic_write_file(
        &checks_dir.join(format!("{result_id}.log")),
        content,
        AtomicWriteOptions::default(),
    )
}

fn make_cancelled_result(
    snap_id: &str,
    cmd: &ProjectCheckCommand,
    checks_dir: &Path,
) -> MangosteenResult<TaskCheckResult> {
    let result_id = format!("{snap_id}-{}", cmd.id);
    let log_rel_path = format!("checks/{result_id}.log");
    let cancel_text = "已手动停止检查";
    write_check_log(checks_dir, &result_id, &format!("{cancel_text}\n"))?;
    Ok(TaskCheckResult {
        id: result_id,
        check_id: cmd.id.clone(),
        name: cmd.name.clone(),
        command: cmd.command.clone(),
        passed: false,
        outcome: Some(CheckOutcome::Cancelled),
        skipped: None,
        skip_reason: None,
        cancelled: Some(true),
        reused_from_run: None,
        exit_code: None,
        timed_out: false,
        duration_ms: 0,
        output_preview: cancel_text.to_string(),
        log_path: log_rel_path,
        ran_at: now_millis_i64(),
    })
}

// ---------------------------------------------------------------------------
// Public API: claim_verified_task_checks & run_task_checks
// ---------------------------------------------------------------------------

/// Passively claims configured check commands verified by the agent during a coding turn
/// onto the exact final `(codeTreeHash, baseBranchHead)` without spawning any child processes
/// or posting noisy system messages to the conversation stream.
///
/// Returns `Ok(None)` when zero applicable configured checks were verified on the final tree.
pub async fn claim_verified_task_checks(
    project_root: &Path,
    task_id: &str,
    verified_results: Option<&HashMap<String, ReusableCheckResult>>,
    opts: ClaimVerifiedTaskChecksOptions,
) -> MangosteenResult<Option<TaskChecksSnapshot>> {
    let Some(code_tree_hash) = opts.code_tree_hash.as_deref().filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let Some(verified_map) = verified_results.filter(|m| !m.is_empty()) else {
        return Ok(None);
    };

    let base = canonical_root(project_root)?;
    let project_meta = read_project_meta(&base)?;
    if is_general_workspace_meta(Some(&project_meta)) {
        return Ok(None);
    }
    let all_commands: Vec<ProjectCheckCommand> = project_meta
        .checks
        .as_ref()
        .map(|c| c.commands.clone())
        .unwrap_or_default();
    if all_commands.is_empty() {
        return Ok(None);
    }

    let state = read_task_state(&base, task_id)?;
    let effective_base_branch_head = if state.worktree.enabled {
        opts.base_branch_head.clone().filter(|s| !s.is_empty())
    } else {
        None
    };
    let checks_dir = task_checks_dir(&base, task_id)?;

    let mut merged_reusable = collect_existing_snapshot_reusable_checks(
        state.latest_checks.as_ref(),
        &all_commands,
        &checks_dir,
        Some(code_tree_hash),
        effective_base_branch_head.as_deref(),
    );
    let mut prior_failures = collect_existing_snapshot_failures(
        state.latest_checks.as_ref(),
        &all_commands,
        Some(code_tree_hash),
        effective_base_branch_head.as_deref(),
    );

    let cmd_by_id: HashMap<&str, &str> = all_commands
        .iter()
        .map(|c| (c.id.as_str(), c.command.trim()))
        .collect();
    let mut freshly_accepted_count = 0usize;
    for (check_id, res) in verified_map {
        let Some(&expected_cmd) = cmd_by_id.get(check_id.as_str()) else {
            continue;
        };
        if can_reuse_verified_check(
            Some(res),
            Some(code_tree_hash),
            effective_base_branch_head.as_deref(),
            Some(expected_cmd),
        ) {
            merged_reusable.insert(check_id.clone(), res.clone());
            prior_failures.remove(check_id);
            freshly_accepted_count += 1;
        }
    }
    if freshly_accepted_count == 0 {
        return Ok(None);
    }

    let needs_path_filter = all_commands
        .iter()
        .any(|cmd| cmd.match_paths.as_ref().is_some_and(|p| !p.is_empty()));
    let changed_files: Vec<String> = match opts.changed_files {
        Some(files) => files,
        None if needs_path_filter => inspect_task_worktree(
            &base,
            task_id,
            InspectTaskWorktreeOptions {
                sync_index: false,
                fresh: false,
            },
        )
        .await?
        .changed_files
        .unwrap_or_default(),
        None => Vec::new(),
    };

    struct EvaluatedClaim<'a> {
        cmd: &'a ProjectCheckCommand,
        skip: bool,
        patterns: Vec<String>,
        matched: Option<ReusableCheckResult>,
        preserved_failure: Option<TaskCheckResult>,
    }

    let mut applicable_count = 0usize;
    let mut verified_applicable_count = 0usize;
    let mut preserved_failure_count = 0usize;
    let mut evaluated = Vec::with_capacity(all_commands.len());

    for cmd in &all_commands {
        let patterns: Vec<String> = cmd
            .match_paths
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        let skip = !patterns.is_empty() && !matches_check_path_patterns(&changed_files, &patterns);
        if !skip {
            applicable_count += 1;
        }
        let matched = if !skip {
            merged_reusable.get(&cmd.id).cloned()
        } else {
            None
        };
        let preserved_failure = if !skip && matched.is_none() {
            prior_failures.get(&cmd.id).cloned()
        } else {
            None
        };
        if matched.is_some() {
            verified_applicable_count += 1;
        }
        if preserved_failure.is_some() {
            preserved_failure_count += 1;
        }
        evaluated.push(EvaluatedClaim {
            cmd,
            skip,
            patterns,
            matched,
            preserved_failure,
        });
    }

    if verified_applicable_count == 0 {
        return Ok(None);
    }

    let snap_id = format!("chk-{}", random_hex_4_bytes());
    fs::create_dir_all(&checks_dir).map_err(|e| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("无法创建检查日志目录: {e}"),
        )
    })?;

    let mut results = Vec::new();
    let short_hash: String = code_tree_hash.chars().take(10).collect();

    for item in evaluated {
        let result_id = format!("{snap_id}-{}", item.cmd.id);
        let log_rel_path = format!("checks/{result_id}.log");
        if item.skip {
            let skip_reason = "未命中触发路径".to_string();
            let skip_text = format!(
                "已跳过：当前任务变更未涉及匹配路径（{}）",
                item.patterns.join(", ")
            );
            write_check_log(&checks_dir, &result_id, &format!("{skip_text}\n"))?;
            results.push(TaskCheckResult {
                id: result_id,
                check_id: item.cmd.id.clone(),
                name: item.cmd.name.clone(),
                command: item.cmd.command.clone(),
                passed: true,
                outcome: Some(CheckOutcome::Skipped),
                skipped: Some(true),
                skip_reason: Some(skip_reason),
                cancelled: None,
                reused_from_run: None,
                exit_code: Some(0),
                timed_out: false,
                duration_ms: 0,
                output_preview: skip_text,
                log_path: log_rel_path,
                ran_at: now_millis_i64(),
            });
            continue;
        }
        if let Some(mut prior) = item.preserved_failure {
            let prior_log = read_prior_check_log(&checks_dir, &prior);
            write_check_log(&checks_dir, &result_id, &prior_log)?;
            prior.id = result_id;
            prior.name = item.cmd.name.clone();
            prior.command = item.cmd.command.clone();
            prior.log_path = log_rel_path;
            results.push(prior);
            continue;
        }
        let Some(matched) = item.matched else {
            continue;
        };
        let header =
            format!("[mangosteen] 复用本轮执行中在同一代码快照（{short_hash}）上通过的检查结果\n");
        let raw_out = if matched.output.starts_with("[mangosteen] 复用") {
            matched.output
        } else if !matched.output.is_empty() {
            format!("{header}\n{}", matched.output)
        } else {
            header
        };
        let sanitized = sanitize_output(&raw_out, MAX_CHECK_LOG_BYTES).text;
        write_check_log(&checks_dir, &result_id, &sanitized)?;
        let preview = format_check_preview(&sanitized);
        results.push(TaskCheckResult {
            id: result_id,
            check_id: item.cmd.id.clone(),
            name: item.cmd.name.clone(),
            command: item.cmd.command.clone(),
            passed: true,
            outcome: Some(CheckOutcome::Passed),
            skipped: None,
            skip_reason: None,
            cancelled: None,
            reused_from_run: Some(true),
            exit_code: Some(0),
            timed_out: false,
            duration_ms: matched.duration_ms,
            output_preview: preview,
            log_path: log_rel_path,
            ran_at: matched.ran_at,
        });
    }

    let all_passed = preserved_failure_count == 0;
    let partial = verified_applicable_count + preserved_failure_count < applicable_count;
    let snapshot = TaskChecksSnapshot {
        id: snap_id,
        ran_at: now_millis_i64(),
        code_tree_hash: Some(code_tree_hash.to_string()),
        base_branch_head: effective_base_branch_head,
        all_passed,
        partial: partial.then_some(true),
        applicable_count: partial.then_some(applicable_count as u64),
        results,
    };

    record_task_checks(&base, task_id, snapshot.clone(), opts.diff_stats).await?;
    Ok(Some(snapshot))
}

/// Executes configured project checks in the task's `codeRoot` and persists transparent
/// check results (never blocks delivery).
pub async fn run_task_checks(
    project_root: &Path,
    task_id: &str,
    opts: RunTaskChecksOptions,
) -> MangosteenResult<TaskChecksSnapshot> {
    let base = canonical_root(project_root)?;
    let project_meta = read_project_meta(&base)?;
    if is_general_workspace_meta(Some(&project_meta)) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码项目，不支持项目 Checks",
        ));
    }

    let state = read_task_state(&base, task_id)?;
    let code_root = resolve_task_code_root(
        &base,
        &state.worktree,
        Some(task_id),
        ResolveTaskCodeRootOptions::default(),
    )?;
    let all_commands: Vec<ProjectCheckCommand> = project_meta
        .checks
        .as_ref()
        .map(|c| c.commands.clone())
        .unwrap_or_default();
    let force_all_selected = opts.check_ids.as_ref().is_some_and(|ids| !ids.is_empty());
    let selected: Vec<ProjectCheckCommand> = all_commands
        .iter()
        .filter(|cmd| match opts.check_ids.as_ref() {
            Some(ids) if !ids.is_empty() => ids.contains(&cmd.id),
            _ => true,
        })
        .cloned()
        .collect();

    let snap_id = format!("chk-{}", random_hex_4_bytes());
    let checks_dir = task_checks_dir(&base, task_id)?;
    fs::create_dir_all(&checks_dir).map_err(|e| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("无法创建检查日志目录: {e}"),
        )
    })?;

    let needs_path_filter = !force_all_selected
        && selected
            .iter()
            .any(|cmd| cmd.match_paths.as_ref().is_some_and(|p| !p.is_empty()));

    let evaluate_commands = {
        let base = base.clone();
        let task_id = task_id.to_string();
        let selected = selected.clone();
        move || {
            let base = base.clone();
            let task_id = task_id.clone();
            let selected = selected.clone();
            async move {
                let changed_files_for_filter = if needs_path_filter {
                    inspect_task_worktree(
                        &base,
                        &task_id,
                        InspectTaskWorktreeOptions {
                            sync_index: false,
                            fresh: false,
                        },
                    )
                    .await?
                    .changed_files
                    .unwrap_or_default()
                } else {
                    Vec::new()
                };
                let evaluated: Vec<(ProjectCheckCommand, bool)> = selected
                    .into_iter()
                    .map(|cmd| {
                        let patterns: Vec<String> = cmd
                            .match_paths
                            .as_deref()
                            .unwrap_or(&[])
                            .iter()
                            .map(|p| p.trim().to_string())
                            .filter(|p| !p.is_empty())
                            .collect();
                        let skip = !force_all_selected
                            && !patterns.is_empty()
                            && !matches_check_path_patterns(&changed_files_for_filter, &patterns);
                        (cmd, skip)
                    })
                    .collect();
                Ok::<_, MangosteenError>(evaluated)
            }
        }
    };

    let commands_to_execute = evaluate_commands().await?;
    let fail_fast = project_meta
        .checks
        .as_ref()
        .and_then(|c| c.fail_fast)
        .unwrap_or(false);
    let timeout_ms = opts.timeout_ms.unwrap_or(DEFAULT_CHECK_TIMEOUT_MS);

    let (pre_snap, pre_base_branch_head) = tokio::join!(
        async {
            observe_git_snapshot(&code_root, SnapshotOptions::default())
                .await
                .ok()
                .flatten()
        },
        async {
            if state.worktree.enabled {
                resolve_base_branch_tip_async(
                    &base,
                    state.worktree.base_branch.as_deref(),
                    state.worktree.base_ref.as_deref(),
                )
                .await
            } else {
                None
            }
        }
    );
    let pre_hash = pre_snap.as_ref().map(|s| s.fingerprint.clone());

    // Build effective reuse pool for same-(codeTreeHash, baseBranchHead) passing results:
    // - Disabled when `force_fresh` is true or when the user explicitly requests specific `check_ids`.
    // - Disabled when `state.latest_checks` is already a complete green snapshot on this exact tree.
    let already_full_green_on_current_tree = state.latest_checks.as_ref().is_some_and(|latest| {
        latest.all_passed
            && latest.partial != Some(true)
            && pre_hash.as_deref().is_some_and(|h| !h.is_empty())
            && latest.code_tree_hash.as_deref() == pre_hash.as_deref()
            && (pre_base_branch_head.is_none()
                || latest.base_branch_head.as_deref() == pre_base_branch_head.as_deref())
    });

    let mut effective_reusable: HashMap<String, ReusableCheckResult> = HashMap::new();
    if !opts.force_fresh && !force_all_selected {
        if !already_full_green_on_current_tree {
            for (id, res) in collect_existing_snapshot_reusable_checks(
                state.latest_checks.as_ref(),
                &all_commands,
                &checks_dir,
                pre_hash.as_deref(),
                pre_base_branch_head.as_deref(),
            ) {
                effective_reusable.insert(id, res);
            }
        }
        if let Some(ref caller_reusable) = opts.reusable_results {
            for (id, res) in caller_reusable {
                effective_reusable.insert(id.clone(), res.clone());
            }
        }
    }

    let allow_reuse = !effective_reusable.is_empty();
    let has_command_needing_exec = commands_to_execute.iter().any(|(cmd, skip)| {
        if *skip {
            return false;
        }
        if allow_reuse
            && can_reuse_verified_check(
                effective_reusable.get(&cmd.id),
                pre_hash.as_deref(),
                pre_base_branch_head.as_deref(),
                Some(&cmd.command),
            )
        {
            return false;
        }
        true
    });

    struct RunBodyOutput {
        results: Vec<TaskCheckResult>,
        code_tree_hash: Option<String>,
        base_branch_head: Option<String>,
    }

    let run_selected_commands =
        |refresh_snapshot: bool, initial_commands: Vec<(ProjectCheckCommand, bool)>| {
            let base = base.clone();
            let code_root = code_root.clone();
            let task_id = task_id.to_string();
            let snap_id = snap_id.clone();
            let checks_dir = checks_dir.clone();
            let worktree_enabled = state.worktree.enabled;
            let worktree_base_branch = state.worktree.base_branch.clone();
            let worktree_base_ref = state.worktree.base_ref.clone();
            let shell_pref = project_meta.shell;
            let signal = opts.signal.clone();
            let on_check_start = opts.on_check_start.clone();
            let effective_reusable = effective_reusable.clone();
            let eval_fn = evaluate_commands.clone();

            async move {
                let lock_code_root = code_root.clone();
                with_code_root_lock(
                &lock_code_root,
                CodeRootLockMode::Read,
                lock_owner("checks:run", &task_id),
                None,
                move |_lease| async move {
                    let cmds = if refresh_snapshot {
                        eval_fn().await?
                    } else {
                        initial_commands
                    };
                    let (git_snap, captured_base_head) = tokio::join!(
                        async {
                            observe_git_snapshot(&code_root, SnapshotOptions::default())
                                .await
                                .ok()
                                .flatten()
                        },
                        async {
                            if worktree_enabled {
                                resolve_base_branch_tip_async(
                                    &base,
                                    worktree_base_branch.as_deref(),
                                    worktree_base_ref.as_deref(),
                                )
                                .await
                            } else {
                                None
                            }
                        }
                    );
                    let mut code_tree_hash = git_snap.map(|s| s.fingerprint);
                    let base_branch_head = captured_base_head;
                    let mut prior_failed = false;
                    let mut executed_any_command = false;
                    let mut results = Vec::with_capacity(cmds.len());

                    for (cmd, skip) in cmds {
                        let result_id = format!("{snap_id}-{}", cmd.id);
                        let log_rel_path = format!("checks/{result_id}.log");
                        if is_aborted(signal.as_ref()) {
                            results.push(make_cancelled_result(&snap_id, &cmd, &checks_dir)?);
                            continue;
                        }
                        if skip {
                            let patterns: Vec<String> = cmd
                                .match_paths
                                .as_deref()
                                .unwrap_or(&[])
                                .iter()
                                .map(|p| p.trim().to_string())
                                .filter(|p| !p.is_empty())
                                .collect();
                            let skip_reason = "未命中触发路径".to_string();
                            let skip_text = format!(
                                "已跳过：当前任务变更未涉及匹配路径（{}）",
                                patterns.join(", ")
                            );
                            write_check_log(&checks_dir, &result_id, &format!("{skip_text}\n"))?;
                            results.push(TaskCheckResult {
                                id: result_id,
                                check_id: cmd.id,
                                name: cmd.name,
                                command: cmd.command,
                                passed: true,
                                outcome: Some(CheckOutcome::Skipped),
                                skipped: Some(true),
                                skip_reason: Some(skip_reason),
                                cancelled: None,
                                reused_from_run: None,
                                exit_code: Some(0),
                                timed_out: false,
                                duration_ms: 0,
                                output_preview: skip_text,
                                log_path: log_rel_path,
                                ran_at: now_millis_i64(),
                            });
                            continue;
                        }
                        if fail_fast && prior_failed {
                            let skip_reason = "前置检查未通过".to_string();
                            let skip_text =
                                "已跳过：前置检查未通过（failFast 已短路后续检查）".to_string();
                            write_check_log(&checks_dir, &result_id, &format!("{skip_text}\n"))?;
                            results.push(TaskCheckResult {
                                id: result_id,
                                check_id: cmd.id,
                                name: cmd.name,
                                command: cmd.command,
                                passed: true,
                                outcome: Some(CheckOutcome::Skipped),
                                skipped: Some(true),
                                skip_reason: Some(skip_reason),
                                cancelled: None,
                                reused_from_run: None,
                                exit_code: Some(0),
                                timed_out: false,
                                duration_ms: 0,
                                output_preview: skip_text,
                                log_path: log_rel_path,
                                ran_at: now_millis_i64(),
                            });
                            continue;
                        }
                        let reused = if allow_reuse {
                            effective_reusable.get(&cmd.id)
                        } else {
                            None
                        };
                        if can_reuse_verified_check(
                            reused,
                            code_tree_hash.as_deref(),
                            base_branch_head.as_deref(),
                            Some(&cmd.command),
                        ) {
                            let matched = reused.unwrap();
                            let short_hash: String = code_tree_hash
                                .as_deref()
                                .unwrap_or("")
                                .chars()
                                .take(10)
                                .collect();
                            let header = format!(
                                "[mangosteen] 复用本轮执行中在同一代码快照（{short_hash}）上通过的检查结果\n"
                            );
                            let full_log = if matched.output.starts_with("[mangosteen] 复用") {
                                matched.output.clone()
                            } else if !matched.output.is_empty() {
                                format!("{header}\n{}", matched.output)
                            } else {
                                header
                            };
                            let sanitized = sanitize_output(&full_log, MAX_CHECK_LOG_BYTES).text;
                            write_check_log(&checks_dir, &result_id, &sanitized)?;
                            let preview = format_check_preview(&sanitized);
                            results.push(TaskCheckResult {
                                id: result_id,
                                check_id: cmd.id,
                                name: cmd.name,
                                command: cmd.command,
                                passed: true,
                                outcome: Some(CheckOutcome::Passed),
                                skipped: None,
                                skip_reason: None,
                                cancelled: None,
                                reused_from_run: Some(true),
                                exit_code: Some(0),
                                timed_out: false,
                                duration_ms: matched.duration_ms,
                                output_preview: preview,
                                log_path: log_rel_path,
                                ran_at: matched.ran_at,
                            });
                            continue;
                        }

                        if let Some(ref cb) = on_check_start {
                            cb(TaskCheckStartInfo {
                                id: cmd.id.clone(),
                                name: cmd.name.clone(),
                                command: cmd.command.clone(),
                            });
                        }
                        executed_any_command = true;
                        let res = exec_check_command(
                            &code_root,
                            &cmd.command,
                            timeout_ms,
                            signal.clone(),
                            shell_pref,
                        )
                        .await;
                        let sanitized = sanitize_output(&res.raw_output, MAX_CHECK_LOG_BYTES).text;
                        write_check_log(&checks_dir, &result_id, &sanitized)?;
                        let preview = format_check_preview(&sanitized);
                        let passed = !res.cancelled && !res.timed_out && res.exit_code == Some(0);
                        if !passed && !res.cancelled {
                            prior_failed = true;
                        }
                        let outcome = if res.cancelled {
                            CheckOutcome::Cancelled
                        } else if res.timed_out {
                            CheckOutcome::TimedOut
                        } else if passed {
                            CheckOutcome::Passed
                        } else {
                            CheckOutcome::Failed
                        };
                        results.push(TaskCheckResult {
                            id: result_id,
                            check_id: cmd.id,
                            name: cmd.name,
                            command: cmd.command,
                            passed,
                            outcome: Some(outcome),
                            skipped: None,
                            skip_reason: None,
                            cancelled: res.cancelled.then_some(true),
                            reused_from_run: None,
                            exit_code: res.exit_code,
                            timed_out: res.timed_out,
                            duration_ms: res.duration_ms,
                            output_preview: preview,
                            log_path: log_rel_path,
                            ran_at: now_millis_i64(),
                        });
                    }

                    // Guard against out-of-band file mutations during check execution: if the working tree
                    // fingerprint drifted while checks were running, never stamp the result as valid for the pre-run hash.
                    if executed_any_command && let Some(ref pre_fp) = code_tree_hash {
                        let after_snap =
                            observe_git_snapshot(&code_root, SnapshotOptions::default())
                                .await
                                .ok()
                                .flatten();
                        if after_snap
                            .as_ref()
                            .map(|s| s.fingerprint.as_str())
                            != Some(pre_fp.as_str())
                        {
                            code_tree_hash = None;
                        }
                    }

                    Ok(RunBodyOutput {
                        results,
                        code_tree_hash,
                        base_branch_head,
                    })
                },
            )
            .await
            }
        };

    let body_out = if has_command_needing_exec {
        let on_wait_cb = opts.on_check_start.as_ref().map(|cb| {
            let cb = Arc::clone(cb);
            move || {
                cb(TaskCheckStartInfo {
                    id: "__queue__".to_string(),
                    name: "等待检查槽位".to_string(),
                    command: String::new(),
                });
            }
        });
        let on_wait_ref: Option<&(dyn Fn() + Send + Sync)> =
            on_wait_cb.as_ref().map(|f| f as &(dyn Fn() + Send + Sync));
        let commands_for_cancel = commands_to_execute.clone();
        let slot_res = with_global_check_slot(on_wait_ref, opts.signal.clone(), move || {
            run_selected_commands(true, commands_to_execute)
        })
        .await?;

        match slot_res {
            Some(out) => out,
            None => {
                let mut cancelled_results = Vec::new();
                if is_aborted(opts.signal.as_ref()) {
                    for (cmd, _) in &commands_for_cancel {
                        cancelled_results.push(make_cancelled_result(&snap_id, cmd, &checks_dir)?);
                    }
                }
                RunBodyOutput {
                    results: cancelled_results,
                    code_tree_hash: None,
                    base_branch_head: None,
                }
            }
        }
    } else {
        run_selected_commands(false, commands_to_execute).await?
    };

    let is_subset_run = force_all_selected && selected.len() < all_commands.len();
    let all_passed = if body_out.results.is_empty() {
        true
    } else {
        body_out.results.iter().all(|r| r.passed)
    };
    let snapshot = TaskChecksSnapshot {
        id: snap_id,
        ran_at: now_millis_i64(),
        code_tree_hash: body_out.code_tree_hash,
        base_branch_head: body_out.base_branch_head,
        all_passed,
        partial: is_subset_run.then_some(true),
        applicable_count: is_subset_run.then_some(all_commands.len() as u64),
        results: body_out.results,
    };

    let inspection = inspect_task_worktree(
        &base,
        task_id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: false,
        },
    )
    .await?;
    record_task_checks(
        &base,
        task_id,
        snapshot.clone(),
        Some(inspection.diff_stats),
    )
    .await?;

    if opts.post_system_message {
        let summary_lines: Vec<String> = if snapshot.results.is_empty() {
            vec![
                "项目未配置任何 Check 命令，可在项目设置中添加 `typecheck` / `test` 等检查项。"
                    .to_string(),
            ]
        } else {
            snapshot
                .results
                .iter()
                .map(|r| {
                    if r.skipped == Some(true) {
                        format!(
                            "- ⊘ **{}** (`{}`) · 已跳过（{}）",
                            r.name,
                            r.command,
                            r.skip_reason.as_deref().unwrap_or("未命中触发路径")
                        )
                    } else if r.cancelled == Some(true) {
                        format!("- ⊘ **{}** (`{}`) · 已手动停止", r.name, r.command)
                    } else {
                        let secs = (r.duration_ms as f64) / 1000.0;
                        let suffix = if r.passed {
                            if r.reused_from_run == Some(true) {
                                "（复用本轮验证）".to_string()
                            } else {
                                String::new()
                            }
                        } else if r.timed_out {
                            "（超时）".to_string()
                        } else {
                            let code_str = r
                                .exit_code
                                .map(|c| c.to_string())
                                .unwrap_or_else(|| "?".to_string());
                            format!("（退出码 {code_str}）")
                        };
                        format!(
                            "- {} **{}** (`{}`) · {:.1}s{}",
                            if r.passed { "✓" } else { "✗" },
                            r.name,
                            r.command,
                            secs,
                            suffix
                        )
                    }
                })
                .collect()
        };
        let mut msg_input =
            AppendTaskMessageInput::new(TaskMessageRole::System, summary_lines.join("\n"));
        msg_input.checks_snapshot = Some(snapshot.clone());
        append_task_message(&base, task_id, msg_input, None).await?;
    }

    Ok(snapshot)
}
