//! Core task state machine, project lifecycle, message/queue/run/check/review/delivery
//! mutations, attachment management, code-root file listing, and sanitized child-process
//! environment construction.
//!
//! Mirrors `src/core/task_engine.ts` and `src/hub/env_sanitizer.ts`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_git::commands::delete_git_refs_with_prefix_sync;
use mgs_protocol::{
    AgentRunRecord, AttachmentMeta, AttachmentSource, ElicitationField, HarnessId, MAX_AGENT_RUNS,
    MAX_ATTACHMENTS_PER_ITEM, MAX_PASTE_BLOCKS, MAX_QUEUED_TURNS, MAX_TASK_ATTACHMENTS,
    MAX_TASK_MESSAGES, MangosteenError, MangosteenErrorCode, MangosteenResult, ModelTarget,
    OutputLanguage, PrState, PrivacyMode, ProjectCheckCommand, ProjectChecksConfig,
    ProjectGitHubConfig, ProjectMetadata, ProjectShellPreference, ProjectWorktreeConfig,
    ProviderSessionCursor, QueuedTurn, ReviewFinding, ReviewFindingDisposition, ReviewReport,
    ReviewVerdict, RunFailureCategory, RunStatus, SCHEMA_VERSION, SlashCommandKind, TaskBranchMode,
    TaskChecksSnapshot, TaskCompactedFileSet, TaskConsultationReport, TaskDeliveryMode,
    TaskDeliveryState, TaskDerivedStatus, TaskDetail, TaskDiffStats, TaskFileMention,
    TaskHandoffTarget, TaskIndexEntry, TaskInteractionMode, TaskMessage, TaskMessageBlock,
    TaskMessageCheckpoint, TaskMessageRole, TaskMessageStepSummary, TaskPasteBlock,
    TaskPasteBlockHint, TaskPromotionRecord, TaskState, TaskStatus, TaskSummary, TaskTier,
    TaskTitleSource, TaskWorktreeSetupStatus, TaskWorktreeState,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::attachments::{
    ServedAttachment, StoreDirectAttachmentInput, claim_attachments, claim_attachments_in_hub,
    read_attachment_for_serve, remove_attachment, store_direct_attachment, task_attachments_dir,
};
use crate::elicitation::normalize_persisted_questions;
use crate::fs::{canonical_root, with_project_write_lock};
use crate::general_workspace::{
    is_general_workspace, remove_general_task_scratch_dir, remove_general_task_scratch_dir_in_hub,
};
use crate::review_evidence::select_review;
use crate::task_store::{
    ObservedTaskContext, PlanMarkdownPatch, TaskMutationOutput, compute_effective_task_signals,
    create_task_record, delete_task_record, ensure_git_local_exclude, generate_task_id,
    is_project_initialized, mutate_task, read_project_meta, read_project_meta_or_null,
    read_task_index, read_task_plan_markdown, read_task_state, rebuild_task_index,
    write_project_meta,
};
use crate::validate::{
    DeriveTitleOptions, DeriveTitlePasteBlock, assert_task_id, derive_title_from_prompt,
    is_default_task_title, normalize_title, sanitize_harness_session_title, sanitize_output,
    truncate_utf8,
};

pub const HUB_INTERRUPTED_ATTENTION_REASON: &str = "Hub 重启导致运行中断，请检查工作区后继续";

const MAX_LIST_CODE_ROOT_FILES: usize = 2000;
const MAX_GIT_LS_FILES_BYTES: usize = 8 * 1024 * 1024;
const CODE_ROOT_IGNORE_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".mangosteen",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".cache",
    "coverage",
];

// ---------------------------------------------------------------------------
// Sanitized child-process environment helpers (mirrors `src/hub/env_sanitizer.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvSanitizePurpose {
    Agent,
    Check,
    Preview,
    Setup,
    AcpTest,
    Terminal,
}

#[derive(Debug, Clone)]
pub struct SanitizeEnvOptions {
    pub purpose: EnvSanitizePurpose,
    pub harness: Option<HarnessId>,
    /// Source host environment (defaults to `std::env::vars()` when `None`).
    pub base_env: Option<BTreeMap<String, String>>,
    /// Explicit overrides applied AFTER filtering (`None` deletes a key).
    pub overrides: Option<BTreeMap<String, Option<String>>>,
    /// Target platform override (e.g. `"win32"` for tests; defaults to host platform).
    pub platform: Option<String>,
}

impl SanitizeEnvOptions {
    pub fn new(purpose: EnvSanitizePurpose) -> Self {
        Self {
            purpose,
            harness: None,
            base_env: None,
            overrides: None,
            platform: None,
        }
    }
}

const INTERNAL_HUB_SECRET_EXACT_KEYS: &[&str] = &[
    "MANGOSTEEN_AUTH_TOKEN",
    "MANGOSTEEN_AUTH_PASSWORD",
    "MANGOSTEEN_SESSION_SECRET",
    "MANGOSTEEN_NODE_TOKEN",
    "MANGOSTEEN_FEISHU_APP_SECRET",
    "MANGOSTEEN_FEISHU_ENCRYPT_KEY",
    "MANGOSTEEN_FEISHU_VERIFICATION_TOKEN",
    "MANGOSTEEN_WEBHOOK_SECRET",
];

const INTERNAL_HUB_SECRET_PREFIXES: &[&str] = &["MANGOSTEEN_HUB_SECRET"];

/// Returns `true` when an environment variable name is a Hub-owned internal control-plane
/// or managed-integration secret that must never leak to child subprocesses.
pub fn is_internal_hub_secret_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    INTERNAL_HUB_SECRET_EXACT_KEYS.contains(&upper.as_str())
        || INTERNAL_HUB_SECRET_PREFIXES
            .iter()
            .any(|prefix| upper.starts_with(prefix))
}

/// Ensures localhost addresses bypass any inherited `HTTP_PROXY` so local bridges
/// (preview servers, local services) never route via proxy.
pub fn build_local_no_proxy_env(
    base_env: Option<&BTreeMap<String, String>>,
) -> BTreeMap<String, String> {
    let existing = match base_env {
        Some(env) => env
            .get("NO_PROXY")
            .or_else(|| env.get("no_proxy"))
            .map(String::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        None => std::env::var("NO_PROXY")
            .ok()
            .or_else(|| std::env::var("no_proxy").ok())
            .unwrap_or_default()
            .trim()
            .to_string(),
    };
    let mut entries: Vec<String> = if existing.is_empty() {
        Vec::new()
    } else {
        existing
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect()
    };
    for host in ["127.0.0.1", "localhost", "::1"] {
        if !entries.iter().any(|item| item == host) {
            entries.push(host.to_string());
        }
    }
    let value = entries.join(",");
    let mut out = BTreeMap::new();
    out.insert("NO_PROXY".to_string(), value.clone());
    out.insert("no_proxy".to_string(), value);
    out
}

/// Builds a child subprocess environment using local high-trust minimal blacklisting:
/// preserves host developer toolchains, SSH agent, proxies, cloud/package credentials,
/// and MCP API keys while stripping Mangosteen Hub's own internal control-plane secrets.
/// On Windows (`platform == "win32"` or `cfg!(windows)`), merges keys case-insensitively
/// so overrides like `PATH` cleanly replace `Path`.
pub fn build_sanitized_child_env(options: &SanitizeEnvOptions) -> BTreeMap<String, String> {
    let case_insensitive = match options.platform.as_deref() {
        Some(p) => p == "win32",
        None => cfg!(windows),
    };
    let owned_host: BTreeMap<String, String>;
    let source: &BTreeMap<String, String> = match options.base_env.as_ref() {
        Some(env) => env,
        None => {
            owned_host = std::env::vars().collect();
            &owned_host
        }
    };

    let mut out: BTreeMap<String, String> = BTreeMap::new();
    let mut key_by_lower: HashMap<String, String> = HashMap::new();

    for (key, val) in source {
        if is_internal_hub_secret_key(key) {
            continue;
        }
        if case_insensitive {
            let lower = key.to_ascii_lowercase();
            if let Some(prev) = key_by_lower.insert(lower, key.clone())
                && prev != *key
            {
                out.remove(&prev);
            }
        }
        out.insert(key.clone(), val.clone());
    }

    if let Some(overrides) = options.overrides.as_ref() {
        for (key, val) in overrides {
            if case_insensitive {
                let lower = key.to_ascii_lowercase();
                if let Some(prev) = key_by_lower.get(&lower).cloned()
                    && prev != *key
                {
                    out.remove(&prev);
                }
                if val.is_none() {
                    key_by_lower.remove(&lower);
                } else {
                    key_by_lower.insert(lower, key.clone());
                }
            }
            match val {
                None => {
                    out.remove(key);
                }
                Some(v) => {
                    out.insert(key.clone(), v.clone());
                }
            }
        }
    }

    out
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

fn random_hex(num_bytes: usize) -> String {
    let mut bytes = Vec::with_capacity(num_bytes);
    while bytes.len() < num_bytes {
        let u = Uuid::new_v4();
        let remaining = num_bytes - bytes.len();
        bytes.extend_from_slice(&u.as_bytes()[..remaining.min(16)]);
    }
    hex::encode(bytes)
}

fn encode_base36(mut value: u64) -> String {
    if value == 0 {
        return "0".to_string();
    }
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut chars = Vec::new();
    while value > 0 {
        chars.push(DIGITS[(value % 36) as usize] as char);
        value /= 36;
    }
    chars.into_iter().rev().collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

// ---------------------------------------------------------------------------
// Project lifecycle
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RuntimeTaskSignals {
    pub is_running: bool,
    pub waiting_elicitation_count: u64,
}

pub fn auto_detect_project_checks(root: &Path) -> MangosteenResult<Vec<ProjectCheckCommand>> {
    let base = canonical_root(root)?;
    let pkg_path = base.join("package.json");
    if !pkg_path.exists() {
        return Ok(Vec::new());
    }
    let Ok(raw_text) = fs::read_to_string(&pkg_path) else {
        return Ok(Vec::new());
    };
    let Ok(pkg) = serde_json::from_str::<Value>(&raw_text) else {
        return Ok(Vec::new());
    };
    let Some(scripts) = pkg.get("scripts").and_then(Value::as_object) else {
        return Ok(Vec::new());
    };
    let has_script = |key: &str| {
        scripts
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    };
    let use_bun = base.join("bun.lock").exists() || base.join("bun.lockb").exists();
    let runner = if use_bun { "bun run" } else { "npm run" };
    let mut commands = Vec::new();
    if has_script("typecheck") {
        commands.push(ProjectCheckCommand {
            id: "typecheck".to_string(),
            name: "Typecheck".to_string(),
            command: format!("{runner} typecheck"),
            match_paths: None,
        });
    }
    if has_script("test") {
        commands.push(ProjectCheckCommand {
            id: "test".to_string(),
            name: "Tests".to_string(),
            command: format!("{runner} test"),
            match_paths: None,
        });
    }
    if has_script("lint") && commands.len() < 3 {
        commands.push(ProjectCheckCommand {
            id: "lint".to_string(),
            name: "Lint".to_string(),
            command: format!("{runner} lint"),
            match_paths: None,
        });
    }
    Ok(commands)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectStatus {
    pub initialized: bool,
    pub root: PathBuf,
    pub project: Option<ProjectMetadata>,
}

pub fn get_project_status(root: &Path) -> MangosteenResult<ProjectStatus> {
    let base = canonical_root(root)?;
    let project = read_project_meta_or_null(&base)?;
    Ok(ProjectStatus {
        initialized: project.is_some(),
        root: base,
        project,
    })
}

pub fn get_project_meta(root: &Path) -> MangosteenResult<ProjectMetadata> {
    read_project_meta(root)
}

#[derive(Debug, Clone, Default)]
pub struct InitProjectInput {
    pub name: Option<String>,
    pub privacy_mode: Option<PrivacyMode>,
    pub output_language: Option<OutputLanguage>,
    pub checks: Option<ProjectChecksConfig>,
    pub worktree: Option<ProjectWorktreeConfig>,
}

pub async fn init_project(
    root: &Path,
    input: InitProjectInput,
) -> MangosteenResult<ProjectMetadata> {
    let base = canonical_root(root)?;
    let base_for_closure = base.clone();
    with_project_write_lock(&base, move || async move {
        let base = base_for_closure;
        if let Some(existing) = read_project_meta_or_null(&base)? {
            return Ok(existing);
        }

        let now = now_millis_i64();
        let privacy_mode = input.privacy_mode.unwrap_or(PrivacyMode::Local);
        let detected_checks = match input.checks.as_ref() {
            Some(c) => c.commands.clone(),
            None => auto_detect_project_checks(&base)?,
        };
        let raw_name = input
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| base.file_name().and_then(|s| s.to_str()))
            .filter(|s| !s.is_empty())
            .unwrap_or("project");
        let name = normalize_title(raw_name)?;

        let mut worktree = ProjectWorktreeConfig {
            enabled: Some(true),
            copy_files: None,
            setup_script: None,
            preview_command: None,
            auto_cleanup_idle_hours: Some(24),
        };
        if let Some(wt) = input.worktree {
            if wt.enabled.is_some() {
                worktree.enabled = wt.enabled;
            }
            if wt.copy_files.is_some() {
                worktree.copy_files = wt.copy_files;
            }
            if wt.setup_script.is_some() {
                worktree.setup_script = wt.setup_script;
            }
            if wt.preview_command.is_some() {
                worktree.preview_command = wt.preview_command;
            }
            if wt.auto_cleanup_idle_hours.is_some() {
                worktree.auto_cleanup_idle_hours = wt.auto_cleanup_idle_hours;
            }
        }

        let candidate = ProjectMetadata {
            schema_version: SCHEMA_VERSION,
            project_id: format!("proj-{}", random_hex(4)),
            kind: None,
            name,
            privacy_mode,
            output_language: input.output_language,
            shell: None,
            checks: Some(ProjectChecksConfig {
                commands: detected_checks,
                fail_fast: input.checks.and_then(|c| c.fail_fast),
            }),
            github: None,
            worktree: Some(worktree),
            created_at: now,
            updated_at: now,
        };
        let meta = write_project_meta(&base, &candidate)?;
        if privacy_mode == PrivacyMode::Local {
            ensure_git_local_exclude(&base)?;
        }
        rebuild_task_index(&base, None)?;
        Ok(meta)
    })
    .await
}

pub async fn ensure_project_initialized(root: &Path) -> MangosteenResult<ProjectMetadata> {
    let base = canonical_root(root)?;
    if let Some(existing) = read_project_meta_or_null(&base)? {
        return Ok(existing);
    }
    init_project(&base, InitProjectInput::default()).await
}

#[derive(Debug, Clone, Default)]
pub struct ProjectWorktreePatch {
    pub enabled: Option<Option<bool>>,
    pub copy_files: Option<Option<Vec<String>>>,
    pub setup_script: Option<Option<String>>,
    pub preview_command: Option<Option<String>>,
    pub auto_cleanup_idle_hours: Option<Option<u64>>,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateProjectConfigPatch {
    pub name: Option<String>,
    pub privacy_mode: Option<PrivacyMode>,
    /// `None` = unchanged, `Some(None)` = clear, `Some(Some(v))` = set.
    pub output_language: Option<Option<OutputLanguage>>,
    /// `None` = unchanged, `Some(None)` = clear, `Some(Some(v))` = set.
    pub shell: Option<Option<ProjectShellPreference>>,
    pub checks: Option<ProjectChecksConfig>,
    /// `None` = unchanged, `Some(None)` = clear, `Some(Some(v))` = set.
    pub github: Option<Option<ProjectGitHubConfig>>,
    pub worktree: Option<ProjectWorktreePatch>,
}

pub async fn update_project_config(
    root: &Path,
    patch: UpdateProjectConfigPatch,
) -> MangosteenResult<ProjectMetadata> {
    let base = canonical_root(root)?;
    let base_for_closure = base.clone();
    with_project_write_lock(&base, move || async move {
        let base = base_for_closure;
        let current = read_project_meta(&base)?;
        let mut next = current.clone();
        if let Some(name) = patch.name {
            next.name = normalize_title(&name)?;
        }
        if let Some(pm) = patch.privacy_mode {
            next.privacy_mode = pm;
        }
        if let Some(lang) = patch.output_language {
            next.output_language = lang;
        }
        if let Some(shell) = patch.shell {
            next.shell = shell;
        }
        if let Some(checks) = patch.checks {
            next.checks = Some(checks);
        }
        if let Some(github) = patch.github {
            next.github = github;
        }
        if let Some(wt_patch) = patch.worktree {
            let mut wt = current.worktree.unwrap_or(ProjectWorktreeConfig {
                enabled: Some(true),
                copy_files: None,
                setup_script: None,
                preview_command: None,
                auto_cleanup_idle_hours: Some(24),
            });
            if let Some(v) = wt_patch.enabled {
                wt.enabled = v;
            }
            if let Some(v) = wt_patch.copy_files {
                wt.copy_files = v;
            }
            if let Some(v) = wt_patch.setup_script {
                wt.setup_script = v;
            }
            if let Some(v) = wt_patch.preview_command {
                wt.preview_command = v;
            }
            if let Some(v) = wt_patch.auto_cleanup_idle_hours {
                wt.auto_cleanup_idle_hours = v;
            }
            next.worktree = Some(wt);
        }
        next.updated_at = now_millis_i64();

        let saved = write_project_meta(&base, &next)?;
        if saved.privacy_mode == PrivacyMode::Local {
            ensure_git_local_exclude(&base)?;
        }
        Ok(saved)
    })
    .await
}

// ---------------------------------------------------------------------------
// Task status derivation, sorting, listing, and detail computation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub struct DeriveTaskStatusInput<'a> {
    pub status: TaskStatus,
    pub attention_reason: Option<&'a str>,
    pub has_pending_questions: bool,
    pub checks_all_passed: Option<bool>,
    pub review_verdict: Option<ReviewVerdict>,
    pub has_code_changes: bool,
    pub has_open_pr: bool,
    pub has_undelivered_changes: bool,
}

pub fn derive_task_status(
    input: &DeriveTaskStatusInput<'_>,
    runtime: RuntimeTaskSignals,
) -> TaskDerivedStatus {
    if input.status == TaskStatus::Closed {
        return TaskDerivedStatus::Closed;
    }
    if runtime.waiting_elicitation_count > 0
        || input.attention_reason.is_some_and(|r| !r.is_empty())
        || (!runtime.is_running && input.has_pending_questions)
    {
        return TaskDerivedStatus::NeedsAttention;
    }
    if runtime.is_running {
        return TaskDerivedStatus::Running;
    }
    if input.checks_all_passed == Some(false) {
        return TaskDerivedStatus::ChecksFailed;
    }
    if matches!(
        input.review_verdict,
        Some(ReviewVerdict::Block | ReviewVerdict::Concern)
    ) {
        return TaskDerivedStatus::ReviewConcern;
    }
    if input.has_open_pr {
        return if input.has_undelivered_changes {
            TaskDerivedStatus::ReadyToDeliver
        } else {
            TaskDerivedStatus::Idle
        };
    }
    if input.has_code_changes {
        return TaskDerivedStatus::ReadyToDeliver;
    }
    TaskDerivedStatus::Idle
}

pub fn compare_task_summaries(a: &TaskSummary, b: &TaskSummary) -> Ordering {
    let pin_a = u8::from(a.pinned == Some(true));
    let pin_b = u8::from(b.pinned == Some(true));
    let run_a = u8::from(a.is_running || a.derived_status == TaskDerivedStatus::Running);
    let run_b = u8::from(b.is_running || b.derived_status == TaskDerivedStatus::Running);
    pin_b
        .cmp(&pin_a)
        .then_with(|| run_b.cmp(&run_a))
        .then_with(|| b.updated_at.cmp(&a.updated_at))
}

pub fn compute_task_summary(entry: TaskIndexEntry, runtime: RuntimeTaskSignals) -> TaskSummary {
    let has_code_changes = entry.diff_stats.files_changed > 0
        || entry.diff_stats.additions > 0
        || entry.diff_stats.deletions > 0;
    let derived_status = derive_task_status(
        &DeriveTaskStatusInput {
            status: entry.status,
            attention_reason: entry.attention_reason.as_deref(),
            has_pending_questions: entry.has_pending_questions == Some(true),
            checks_all_passed: entry.checks_all_passed,
            review_verdict: entry.review_verdict,
            has_code_changes,
            has_open_pr: entry.pr.as_ref().is_some_and(|p| p.state == PrState::Open),
            has_undelivered_changes: entry.has_undelivered_changes == Some(true),
        },
        runtime,
    );
    TaskSummary {
        entry,
        derived_status,
        is_running: runtime.is_running,
        waiting_elicitation_count: runtime.waiting_elicitation_count,
    }
}

#[derive(Debug, Clone, Default)]
pub struct ComputeTaskDetailOptions<'a> {
    pub diff_stats: Option<TaskDiffStats>,
    pub current_code_tree_hash: Option<&'a str>,
    pub behind_commits: Option<u64>,
    pub current_base_branch_head: Option<&'a str>,
    /// Tri-state matching JS: `None` = `undefined`, `Some(None)` = `null`, `Some(Some(h))` = hash.
    pub current_baseline_head: Option<Option<&'a str>>,
    pub runtime: RuntimeTaskSignals,
}

pub fn compute_task_detail(
    root: &Path,
    state: TaskState,
    opts: &ComputeTaskDetailOptions<'_>,
) -> MangosteenResult<TaskDetail> {
    let plan_markdown = read_task_plan_markdown(root, &state.id)?;
    let diff_stats = opts.diff_stats.unwrap_or_default();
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
    let behind_commits = if is_closed {
        0
    } else {
        opts.behind_commits.unwrap_or(0)
    };
    let signals = compute_effective_task_signals(
        &state,
        &ObservedTaskContext {
            current_code_tree_hash,
            current_base_branch_head,
            current_baseline_head: opts.current_baseline_head,
        },
    );
    let has_code_changes =
        diff_stats.files_changed > 0 || diff_stats.additions > 0 || diff_stats.deletions > 0;
    let has_open_pr = !is_closed
        && state.delivery.as_ref().is_some_and(|d| {
            d.mode == TaskDeliveryMode::Pr
                && d.pr.as_ref().is_some_and(|p| p.state == PrState::Open)
        });
    let derived_status = derive_task_status(
        &DeriveTaskStatusInput {
            status: state.status,
            attention_reason: state.attention_reason.as_deref(),
            has_pending_questions: signals.has_pending_questions,
            checks_all_passed: signals.checks_all_passed,
            review_verdict: signals.review_verdict,
            has_code_changes,
            has_open_pr,
            has_undelivered_changes: signals.has_undelivered_changes,
        },
        opts.runtime,
    );
    let selected_review = select_review(
        &state,
        current_code_tree_hash,
        current_base_branch_head,
        opts.current_baseline_head,
    )
    .cloned();
    let mut detail_state = state;
    detail_state.latest_review = selected_review;

    Ok(TaskDetail {
        recovery_target: None,
        native_review_targets: None,
        state: detail_state,
        derived_status,
        plan_markdown,
        diff_stats,
        checks_stale: signals.checks_stale,
        review_stale: signals.review_stale,
        checks_base_drifted: Some(signals.checks_base_drifted),
        review_base_drifted: Some(signals.review_base_drifted),
        behind_commits: Some(behind_commits),
        current_base_branch_head: current_base_branch_head.map(ToString::to_string),
        current_code_tree_hash: current_code_tree_hash.map(ToString::to_string),
        is_running: opts.runtime.is_running,
        waiting_elicitation_count: opts.runtime.waiting_elicitation_count,
    })
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ListTasksScope {
    #[default]
    Open,
    Closed,
    All,
}

#[derive(Debug, Clone, Default)]
pub struct ListTasksOptions<'a> {
    pub scope: ListTasksScope,
    pub query: Option<&'a str>,
    pub runtime_by_task_id: Option<&'a HashMap<String, RuntimeTaskSignals>>,
}

pub fn list_tasks(root: &Path, opts: &ListTasksOptions<'_>) -> MangosteenResult<Vec<TaskSummary>> {
    let base = canonical_root(root)?;
    if !is_project_initialized(&base) {
        return Ok(Vec::new());
    }
    let index = read_task_index(&base)?;
    let q = opts.query.unwrap_or("").trim().to_lowercase();

    let mut summaries = Vec::new();
    for entry in index.tasks {
        match opts.scope {
            ListTasksScope::Open if entry.status != TaskStatus::Open => continue,
            ListTasksScope::Closed if entry.status != TaskStatus::Closed => continue,
            _ => {}
        }
        if !q.is_empty()
            && !entry.title.to_lowercase().contains(&q)
            && !entry.id.to_lowercase().contains(&q)
            && !entry
                .branch
                .as_deref()
                .unwrap_or("")
                .to_lowercase()
                .contains(&q)
            && !entry
                .base_branch
                .as_deref()
                .unwrap_or("")
                .to_lowercase()
                .contains(&q)
        {
            continue;
        }
        let runtime = opts
            .runtime_by_task_id
            .and_then(|m| m.get(&entry.id).copied())
            .unwrap_or_default();
        summaries.push(compute_task_summary(entry, runtime));
    }
    summaries.sort_by(compare_task_summaries);
    Ok(summaries)
}

#[derive(Debug, Clone, Default)]
pub struct GetTaskOptions<'a> {
    pub diff_stats: Option<TaskDiffStats>,
    /// Tri-state: `None` = omitted (`undefined`), `Some(None)` = `null`, `Some(Some(h))` = hash.
    pub current_code_tree_hash: Option<Option<&'a str>>,
    pub behind_commits: Option<u64>,
    /// Tri-state: `None` = omitted (`undefined`), `Some(None)` = `null`, `Some(Some(h))` = hash.
    pub current_base_branch_head: Option<Option<&'a str>>,
    /// Tri-state: `None` = omitted (`undefined`), `Some(None)` = `null`, `Some(Some(h))` = hash.
    pub current_baseline_head: Option<Option<&'a str>>,
    pub runtime: RuntimeTaskSignals,
}

pub fn get_task(
    root: &Path,
    task_id: &str,
    opts: &GetTaskOptions<'_>,
) -> MangosteenResult<TaskDetail> {
    let base = canonical_root(root)?;
    assert_task_id(task_id)?;
    let state = read_task_state(&base, task_id)?;
    let has_evidenced_review = state
        .latest_review
        .as_ref()
        .is_some_and(|r| r.evidence.is_some())
        || state.messages.iter().any(|m| {
            m.review_report
                .as_ref()
                .is_some_and(|r| r.evidence.is_some())
        });

    if opts.current_code_tree_hash.is_none()
        && opts.current_base_branch_head.is_none()
        && has_evidenced_review
    {
        let index = read_task_index(&base)?;
        let cached = index.tasks.iter().find(|t| t.id == state.id);
        let detail_opts = ComputeTaskDetailOptions {
            diff_stats: opts.diff_stats,
            current_code_tree_hash: cached.and_then(|c| c.observed_code_tree_hash.as_deref()),
            behind_commits: opts.behind_commits,
            current_base_branch_head: cached.and_then(|c| c.observed_base_branch_head.as_deref()),
            current_baseline_head: cached
                .and_then(|c| c.observed_baseline_head.as_deref())
                .map(Some),
            runtime: opts.runtime,
        };
        return compute_task_detail(&base, state, &detail_opts);
    }

    let detail_opts = ComputeTaskDetailOptions {
        diff_stats: opts.diff_stats,
        current_code_tree_hash: opts.current_code_tree_hash.flatten(),
        behind_commits: opts.behind_commits,
        current_base_branch_head: opts.current_base_branch_head.flatten(),
        current_baseline_head: opts.current_baseline_head,
        runtime: opts.runtime,
    };
    compute_task_detail(&base, state, &detail_opts)
}

/// Alias for [`get_task`].
pub fn get_task_detail(
    root: &Path,
    task_id: &str,
    opts: &GetTaskOptions<'_>,
) -> MangosteenResult<TaskDetail> {
    get_task(root, task_id, opts)
}

// ---------------------------------------------------------------------------
// Task CRUD & title adoption
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct CreateTaskWorktreeInput {
    pub enabled: Option<bool>,
    pub branch_mode: Option<TaskBranchMode>,
    pub branch_owned: Option<bool>,
    pub path: Option<String>,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub base_ref: Option<String>,
    pub base_head: Option<String>,
    pub setup_status: Option<TaskWorktreeSetupStatus>,
    pub setup_error: Option<String>,
    pub copied_files: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default)]
pub struct CreateTaskInput {
    pub title: Option<String>,
    pub initial_prompt: Option<String>,
    pub mentions: Option<Vec<TaskFileMention>>,
    pub paste_block_hints: Option<Vec<TaskPasteBlockHint>>,
    pub mode: Option<TaskInteractionMode>,
    pub tier: Option<TaskTier>,
    pub worktree: Option<CreateTaskWorktreeInput>,
}

pub async fn create_task(root: &Path, input: CreateTaskInput) -> MangosteenResult<TaskState> {
    let base = canonical_root(root)?;
    if !is_project_initialized(&base) {
        init_project(&base, InitProjectInput::default()).await?;
    }
    let is_general = is_general_workspace(&base);
    let now = now_millis_i64();
    let id = generate_task_id();
    let default_title = if is_general { "新对话" } else { "新任务" };

    let (title, title_source) =
        if let Some(t) = input.title.as_deref().filter(|s| !s.trim().is_empty()) {
            (normalize_title(t)?, TaskTitleSource::User)
        } else if let Some(p) = input
            .initial_prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let resolved_paste_blocks =
                resolve_paste_blocks_from_hints(p, input.paste_block_hints.as_deref());
            let derive_opts = DeriveTitleOptions {
                fallback: Some(default_title.to_string()),
                attachment_names: Vec::new(),
                mention_paths: input
                    .mentions
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(|m| m.path.clone())
                    .collect(),
                paste_blocks: resolved_paste_blocks
                    .iter()
                    .map(|b| DeriveTitlePasteBlock {
                        start: b.start,
                        end: b.end,
                    })
                    .collect(),
            };
            let derived = derive_title_from_prompt(p, Some(&derive_opts));
            let source = if is_default_task_title(&derived) {
                TaskTitleSource::Default
            } else {
                TaskTitleSource::Derived
            };
            (derived, source)
        } else {
            (default_title.to_string(), TaskTitleSource::Default)
        };

    let worktree = if is_general {
        TaskWorktreeState {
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
        }
    } else {
        let wt = input.worktree.unwrap_or_default();
        let enabled = wt.enabled.unwrap_or(true);
        let branch_mode = wt.branch_mode.unwrap_or(if enabled {
            TaskBranchMode::Spawn
        } else {
            TaskBranchMode::MainDir
        });
        let branch_owned = wt
            .branch_owned
            .unwrap_or(branch_mode == TaskBranchMode::Spawn);
        TaskWorktreeState {
            enabled,
            branch_mode: Some(branch_mode),
            branch_owned: Some(branch_owned),
            path: wt.path,
            branch: wt.branch,
            base_branch: wt.base_branch,
            base_ref: wt.base_ref,
            base_head: wt.base_head,
            setup_status: wt.setup_status,
            setup_error: wt.setup_error,
            copied_files: wt.copied_files,
            recycled_at: None,
        }
    };

    let state = TaskState {
        schema_version: SCHEMA_VERSION,
        id,
        title,
        title_source: Some(title_source),
        status: TaskStatus::Open,
        pinned: None,
        revision: 1,
        mode: input.mode.unwrap_or(TaskInteractionMode::Auto),
        tier: input.tier.unwrap_or(TaskTier::Standard),
        worktree,
        messages: Vec::new(),
        queued_turns: Vec::new(),
        runs: Vec::new(),
        provider_sessions: BTreeMap::new(),
        next_dispatch_seq: None,
        latest_checks: None,
        latest_review: None,
        delivery: None,
        attachments: Vec::new(),
        attention_reason: None,
        compacted_summary: None,
        compacted_up_to_message_id: None,
        compacted_files: None,
        promoted_to: None,
        handed_off_from: None,
        handed_off_to: None,
        created_at: now,
        updated_at: now,
        closed_at: None,
    };

    let created = create_task_record(&base, &state, None).await?;
    if let Ok(att_dir) = task_attachments_dir(&base, &created.id) {
        let _ = fs::create_dir_all(att_dir);
    }
    Ok(created)
}

#[derive(Debug, Clone, Default)]
pub struct TaskWorktreePatch {
    pub enabled: Option<bool>,
    pub branch_mode: Option<Option<TaskBranchMode>>,
    pub branch_owned: Option<Option<bool>>,
    pub path: Option<Option<String>>,
    pub branch: Option<Option<String>>,
    pub base_branch: Option<Option<String>>,
    pub base_ref: Option<Option<String>>,
    pub base_head: Option<Option<String>>,
    pub setup_status: Option<Option<TaskWorktreeSetupStatus>>,
    pub setup_error: Option<Option<String>>,
    pub copied_files: Option<Option<Vec<String>>>,
    pub recycled_at: Option<Option<i64>>,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateTaskMetaPatch {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub mode: Option<TaskInteractionMode>,
    pub tier: Option<TaskTier>,
    pub worktree: Option<TaskWorktreePatch>,
    pub attention_reason: Option<Option<String>>,
    pub compacted_summary: Option<Option<String>>,
    pub compacted_files: Option<Option<TaskCompactedFileSet>>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct UpdateTaskMetaOptions {
    pub expected_revision: Option<u64>,
    pub preserve_updated_at: Option<bool>,
}

pub async fn update_task_meta(
    root: &Path,
    task_id: &str,
    patch: UpdateTaskMetaPatch,
    opts: UpdateTaskMetaOptions,
) -> MangosteenResult<TaskState> {
    let preserve_updated_at = opts.preserve_updated_at.unwrap_or_else(|| {
        patch.pinned.is_some()
            && patch.title.is_none()
            && patch.mode.is_none()
            && patch.tier.is_none()
            && patch.worktree.is_none()
            && patch.attention_reason.is_none()
            && patch.compacted_summary.is_none()
            && patch.compacted_files.is_none()
    });

    mutate_task(
        root,
        task_id,
        opts.expected_revision,
        move |current, _now| async move {
            let mut next = current;
            if let Some(title) = patch.title {
                next.title = normalize_title(&title)?;
                next.title_source = Some(TaskTitleSource::User);
            }
            if let Some(mode) = patch.mode {
                next.mode = mode;
            }
            if let Some(tier) = patch.tier {
                next.tier = tier;
            }
            if let Some(wt_patch) = patch.worktree {
                if let Some(v) = wt_patch.enabled {
                    next.worktree.enabled = v;
                }
                if let Some(v) = wt_patch.branch_mode {
                    next.worktree.branch_mode = v;
                }
                if let Some(v) = wt_patch.branch_owned {
                    next.worktree.branch_owned = v;
                }
                if let Some(v) = wt_patch.path {
                    next.worktree.path = v;
                }
                if let Some(v) = wt_patch.branch {
                    next.worktree.branch = v;
                }
                if let Some(v) = wt_patch.base_branch {
                    next.worktree.base_branch = v;
                }
                if let Some(v) = wt_patch.base_ref {
                    next.worktree.base_ref = v;
                }
                if let Some(v) = wt_patch.base_head {
                    next.worktree.base_head = v;
                }
                if let Some(v) = wt_patch.setup_status {
                    next.worktree.setup_status = v;
                }
                if let Some(v) = wt_patch.setup_error {
                    next.worktree.setup_error = v;
                }
                if let Some(v) = wt_patch.copied_files {
                    next.worktree.copied_files = v;
                }
                if let Some(v) = wt_patch.recycled_at {
                    next.worktree.recycled_at = v;
                }
            }
            if let Some(reason) = patch.attention_reason {
                next.attention_reason = reason;
            }
            if let Some(summary) = patch.compacted_summary {
                next.compacted_summary = summary;
            }
            if let Some(files) = patch.compacted_files {
                next.compacted_files = files;
            }
            if let Some(pinned) = patch.pinned {
                next.pinned = if pinned { Some(true) } else { None };
            }
            let mut out = TaskMutationOutput::state_only(next);
            out.preserve_updated_at = preserve_updated_at;
            Ok(out)
        },
    )
    .await
}

/// Returns true when a task's title is still eligible to be upgraded by a harness-native session title.
pub fn is_task_auto_title_eligible(title: &str, title_source: Option<TaskTitleSource>) -> bool {
    match title_source {
        Some(TaskTitleSource::Default | TaskTitleSource::Derived) => true,
        Some(TaskTitleSource::User | TaskTitleSource::Harness) => false,
        None => is_default_task_title(title),
    }
}

#[derive(Debug, Clone)]
pub struct ApplyHarnessTitleResult {
    pub updated: bool,
    pub state: Option<TaskState>,
}

/// Applies a protocol-native session title reported by an upstream agent harness (e.g. AGY / Codex / Custom ACP).
/// Never overwrites user-edited titles or previously applied harness titles, and preserves `updatedAt`.
pub async fn apply_harness_task_title(
    root: &Path,
    task_id: &str,
    raw_title: &str,
) -> MangosteenResult<ApplyHarnessTitleResult> {
    let Some(clean_title) = sanitize_harness_session_title(raw_title) else {
        return Ok(ApplyHarnessTitleResult {
            updated: false,
            state: None,
        });
    };
    let updated_flag = Arc::new(Mutex::new(false));
    let updated_flag_inner = Arc::clone(&updated_flag);

    let state = mutate_task(root, task_id, None, move |current, _now| async move {
        if !is_task_auto_title_eligible(&current.title, current.title_source) {
            let mut out = TaskMutationOutput::state_only(current);
            out.preserve_updated_at = true;
            return Ok(out);
        }
        if current.title == clean_title {
            if current.title_source == Some(TaskTitleSource::Harness) {
                let mut out = TaskMutationOutput::state_only(current);
                out.preserve_updated_at = true;
                return Ok(out);
            }
            if let Ok(mut guard) = updated_flag_inner.lock() {
                *guard = true;
            }
            let mut next = current;
            next.title_source = Some(TaskTitleSource::Harness);
            let mut out = TaskMutationOutput::state_only(next);
            out.preserve_updated_at = true;
            return Ok(out);
        }
        if let Ok(mut guard) = updated_flag_inner.lock() {
            *guard = true;
        }
        let mut next = current;
        next.title = clean_title;
        next.title_source = Some(TaskTitleSource::Harness);
        let mut out = TaskMutationOutput::state_only(next);
        out.preserve_updated_at = true;
        Ok(out)
    })
    .await?;

    let updated = updated_flag.lock().map(|g| *g).unwrap_or(false);
    Ok(ApplyHarnessTitleResult {
        updated,
        state: Some(state),
    })
}

// ---------------------------------------------------------------------------
// Paste blocks resolution (UTF-16 index parity with JavaScript strings)
// ---------------------------------------------------------------------------

struct Utf16IndexMap {
    /// Length `text_utf16_len + 1`: `Some(byte_offset)` for valid char boundaries, `None` for low surrogate.
    u16_to_byte: Vec<Option<usize>>,
    /// Sorted `(byte_offset, u16_offset)` pairs for every char boundary + end.
    byte_to_u16: Vec<(usize, usize)>,
    utf16_len: usize,
}

impl Utf16IndexMap {
    fn new(text: &str) -> Self {
        let mut u16_to_byte = Vec::with_capacity(text.len() + 1);
        let mut byte_to_u16 = Vec::with_capacity(text.len() + 1);
        let mut u16_pos = 0usize;
        for (byte_idx, ch) in text.char_indices() {
            byte_to_u16.push((byte_idx, u16_pos));
            u16_to_byte.push(Some(byte_idx));
            if ch.len_utf16() == 2 {
                u16_to_byte.push(None);
            }
            u16_pos += ch.len_utf16();
        }
        byte_to_u16.push((text.len(), u16_pos));
        u16_to_byte.push(Some(text.len()));
        Self {
            u16_to_byte,
            byte_to_u16,
            utf16_len: u16_pos,
        }
    }

    fn byte_to_u16(&self, byte_idx: usize) -> Option<usize> {
        self.byte_to_u16
            .binary_search_by_key(&byte_idx, |(b, _)| *b)
            .ok()
            .map(|i| self.byte_to_u16[i].1)
    }

    fn next_char_byte_from_u16(&self, mut u16_idx: usize) -> Option<usize> {
        while u16_idx <= self.utf16_len {
            if let Some(b) = self.u16_to_byte[u16_idx] {
                return Some(b);
            }
            u16_idx += 1;
        }
        None
    }
}

/// Resolves client paste-block hints against normalized message text using UTF-16 code-unit
/// offsets and UTF-8 SHA-256 verification, matching `resolvePasteBlocksFromHints` in TS.
pub fn resolve_paste_blocks_from_hints(
    text: &str,
    hints: Option<&[TaskPasteBlockHint]>,
) -> Vec<TaskPasteBlock> {
    let Some(hints) = hints else {
        return Vec::new();
    };
    if text.is_empty() || hints.is_empty() {
        return Vec::new();
    }

    let map = Utf16IndexMap::new(text);
    let mut blocks = Vec::new();
    let mut cursor_u16 = 0usize;

    for hint in hints {
        if blocks.len() >= MAX_PASTE_BLOCKS {
            break;
        }
        let len = hint.length;
        let prefix = hint.prefix.as_str();
        let prefix_u16_len = prefix.encode_utf16().count();
        let is_valid_sha =
            hint.sha256.len() == 64 && hint.sha256.bytes().all(|b| b.is_ascii_hexdigit());
        if len == 0
            || len > map.utf16_len
            || prefix.is_empty()
            || prefix_u16_len > len
            || !is_valid_sha
            || hint.line_count < 1
        {
            continue;
        }
        let target_sha = hint.sha256.to_ascii_lowercase();
        let mut search_from_u16 = cursor_u16;
        while search_from_u16 + len <= map.utf16_len {
            let Some(start_byte) = map.next_char_byte_from_u16(search_from_u16) else {
                break;
            };
            let Some(rel_byte) = text[start_byte..].find(prefix) else {
                break;
            };
            let match_byte = start_byte + rel_byte;
            let Some(idx_u16) = map.byte_to_u16(match_byte) else {
                break;
            };
            if idx_u16 + len > map.utf16_len {
                break;
            }
            if let Some(end_byte) = map.u16_to_byte[idx_u16 + len] {
                let candidate = &text[match_byte..end_byte];
                let actual_sha = sha256_hex(candidate.as_bytes());
                if actual_sha == target_sha {
                    blocks.push(TaskPasteBlock {
                        start: idx_u16,
                        end: idx_u16 + len,
                        line_count: hint.line_count,
                        kind: hint.kind,
                    });
                    cursor_u16 = idx_u16 + len;
                    break;
                }
            }
            search_from_u16 = idx_u16 + 1;
        }
    }
    blocks
}

fn sanitize_explicit_paste_blocks(
    text: &str,
    blocks: Option<&[TaskPasteBlock]>,
) -> Vec<TaskPasteBlock> {
    let Some(blocks) = blocks else {
        return Vec::new();
    };
    if text.is_empty() || blocks.is_empty() {
        return Vec::new();
    }
    let text_u16_len = text.encode_utf16().count();
    let mut out = Vec::new();
    let mut prev_end = 0usize;
    for b in blocks {
        if out.len() >= MAX_PASTE_BLOCKS {
            break;
        }
        if b.start < prev_end || b.start >= b.end || b.end > text_u16_len || b.line_count < 1 {
            continue;
        }
        out.push(TaskPasteBlock {
            start: b.start,
            end: b.end,
            line_count: b.line_count,
            kind: b.kind,
        });
        prev_end = b.end;
    }
    out
}

// ---------------------------------------------------------------------------
// Messages & queued turns
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct ReviewObservation {
    pub code_tree_hash: Option<String>,
    pub current_base_branch_head: Option<String>,
    pub base_head: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AppendTaskMessageInput {
    pub id: Option<String>,
    pub at: Option<i64>,
    pub role: TaskMessageRole,
    pub text: String,
    pub mode: Option<TaskInteractionMode>,
    pub run_id: Option<String>,
    pub harness: Option<String>,
    pub model: Option<String>,
    pub effective_model: Option<String>,
    pub model_fallback: Option<bool>,
    pub attachments: Option<Vec<AttachmentMeta>>,
    pub mentions: Option<Vec<TaskFileMention>>,
    pub paste_blocks: Option<Vec<TaskPasteBlock>>,
    pub paste_block_hints: Option<Vec<TaskPasteBlockHint>>,
    pub slash_command: Option<SlashCommandKind>,
    pub skill_name: Option<String>,
    pub steps_summary: Option<TaskMessageStepSummary>,
    pub blocks: Option<Vec<TaskMessageBlock>>,
    pub checkpoint: Option<TaskMessageCheckpoint>,
    pub review_report: Option<ReviewReport>,
    pub consultation: Option<TaskConsultationReport>,
    pub checks_snapshot: Option<TaskChecksSnapshot>,
    pub questions: Option<Vec<ElicitationField>>,
    pub auto_title: Option<bool>,
    pub preserve_updated_at: bool,
    pub review_observation: Option<ReviewObservation>,
}

impl AppendTaskMessageInput {
    pub fn new(role: TaskMessageRole, text: impl Into<String>) -> Self {
        Self {
            id: None,
            at: None,
            role,
            text: text.into(),
            mode: None,
            run_id: None,
            harness: None,
            model: None,
            effective_model: None,
            model_fallback: None,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            paste_block_hints: None,
            slash_command: None,
            skill_name: None,
            steps_summary: None,
            blocks: None,
            checkpoint: None,
            review_report: None,
            consultation: None,
            checks_snapshot: None,
            questions: None,
            auto_title: None,
            preserve_updated_at: false,
            review_observation: None,
        }
    }
}

pub struct AppendTaskMessagePrecondition {
    pub revision: u64,
    pub check: Box<dyn FnOnce() -> MangosteenResult<()> + Send>,
}

#[derive(Debug, Clone)]
pub struct AppendTaskMessageResult {
    pub state: TaskState,
    pub message: TaskMessage,
}

pub fn trim_task_messages(mut messages: Vec<TaskMessage>) -> Vec<TaskMessage> {
    while messages.len() > MAX_TASK_MESSAGES {
        let preserve_first = messages[0].role == TaskMessageRole::User
            && (messages[0].slash_command.is_none()
                || messages[0].slash_command == Some(SlashCommandKind::Plan));
        let remove_idx = if preserve_first && messages.len() > 1 {
            1
        } else {
            0
        };
        messages.remove(remove_idx);
    }
    messages
}

pub async fn append_task_message(
    root: &Path,
    task_id: &str,
    input: AppendTaskMessageInput,
    precondition: Option<AppendTaskMessagePrecondition>,
) -> MangosteenResult<AppendTaskMessageResult> {
    let base = canonical_root(root)?;
    let task_id_owned = task_id.to_string();
    let expected_revision = precondition.as_ref().map(|p| p.revision);
    let check_fn = precondition.map(|p| p.check);

    let resolved_paste_blocks = if input.paste_blocks.as_ref().is_some_and(|v| !v.is_empty()) {
        sanitize_explicit_paste_blocks(&input.text, input.paste_blocks.as_deref())
    } else if input
        .paste_block_hints
        .as_ref()
        .is_some_and(|v| !v.is_empty())
    {
        resolve_paste_blocks_from_hints(&input.text, input.paste_block_hints.as_deref())
    } else {
        Vec::new()
    };

    let normalized_questions = if input.questions.as_ref().is_some_and(|v| !v.is_empty()) {
        normalize_persisted_questions(input.questions.as_deref())
    } else {
        Vec::new()
    };

    let created_slot: Arc<Mutex<Option<TaskMessage>>> = Arc::new(Mutex::new(None));
    let created_slot_inner = Arc::clone(&created_slot);
    let base_for_closure = base.clone();

    let state = mutate_task(
        &base,
        task_id,
        expected_revision,
        move |current, now| async move {
            if let Some(check) = check_fn {
                check()?;
            }

            let created = TaskMessage {
                delegation: None,
                id: input.id.unwrap_or_else(|| format!("msg-{}", random_hex(5))),
                role: input.role,
                at: input.at.unwrap_or(now),
                text: input.text.clone(),
                mode: input.mode,
                run_id: input.run_id,
                harness: input.harness,
                model: input.model,
                effective_model: input.effective_model,
                model_fallback: input.model_fallback,
                attachments: input.attachments.filter(|v| !v.is_empty()),
                mentions: input.mentions.filter(|v| !v.is_empty()),
                paste_blocks: (!resolved_paste_blocks.is_empty())
                    .then_some(resolved_paste_blocks.clone()),
                slash_command: input.slash_command,
                skill_name: input.skill_name,
                steps_summary: input.steps_summary,
                blocks: input.blocks.filter(|v| !v.is_empty()),
                checkpoint: input.checkpoint,
                review_report: input.review_report.clone(),
                consultation: input.consultation,
                checks_snapshot: input.checks_snapshot,
                questions: (!normalized_questions.is_empty()).then_some(normalized_questions),
            };
            if let Ok(mut guard) = created_slot_inner.lock() {
                *guard = Some(created.clone());
            }

            let mut next_messages = current.messages.clone();
            next_messages.push(created.clone());
            let next_messages = trim_task_messages(next_messages);

            let has_title_signal = !created.text.trim().is_empty()
                || created.attachments.as_ref().is_some_and(|v| !v.is_empty())
                || created.mentions.as_ref().is_some_and(|v| !v.is_empty());
            let is_default_unset_title = current.title_source == Some(TaskTitleSource::Default)
                || (current.title_source.is_none() && is_default_task_title(&current.title));
            let should_auto_title = input.auto_title != Some(false)
                && created.role == TaskMessageRole::User
                && current.messages.is_empty()
                && is_default_unset_title
                && has_title_signal;

            let (derived_title, next_title_source) = if should_auto_title {
                let derive_opts = DeriveTitleOptions {
                    fallback: Some(current.title.clone()),
                    attachment_names: created
                        .attachments
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .map(|a| a.name.clone())
                        .collect(),
                    mention_paths: created
                        .mentions
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .map(|m| m.path.clone())
                        .collect(),
                    paste_blocks: resolved_paste_blocks
                        .iter()
                        .map(|b| DeriveTitlePasteBlock {
                            start: b.start,
                            end: b.end,
                        })
                        .collect(),
                };
                let t = derive_title_from_prompt(&created.text, Some(&derive_opts));
                let src = if is_default_task_title(&t) {
                    Some(TaskTitleSource::Default)
                } else {
                    Some(TaskTitleSource::Derived)
                };
                (t, src)
            } else {
                (current.title.clone(), current.title_source)
            };

            let mut next = current.clone();
            next.title = derived_title;
            next.title_source = next_title_source;
            next.messages = next_messages;
            if created.role == TaskMessageRole::User {
                next.attention_reason = None;
            }

            // Archive and select in one project-lock transaction. Only an independent workspace
            // observation may update the index, never a hash supplied by the returning reviewer.
            let observation = input.review_observation;
            if input
                .review_report
                .as_ref()
                .and_then(|r| r.evidence.as_ref())
                .is_some()
            {
                let cached = if observation.is_none() {
                    read_task_index(&base_for_closure)?
                        .tasks
                        .into_iter()
                        .find(|t| t.id == task_id_owned)
                } else {
                    None
                };
                let tree = observation
                    .as_ref()
                    .and_then(|o| o.code_tree_hash.as_deref())
                    .or_else(|| {
                        cached
                            .as_ref()
                            .and_then(|c| c.observed_code_tree_hash.as_deref())
                    });
                let tip = observation
                    .as_ref()
                    .and_then(|o| o.current_base_branch_head.as_deref())
                    .or_else(|| {
                        cached
                            .as_ref()
                            .and_then(|c| c.observed_base_branch_head.as_deref())
                    });
                let baseline = observation
                    .as_ref()
                    .and_then(|o| o.base_head.as_deref())
                    .or_else(|| {
                        cached
                            .as_ref()
                            .and_then(|c| c.observed_baseline_head.as_deref())
                    })
                    .map(Some);
                next.latest_review = select_review(&next, tree, tip, baseline).cloned();
            }

            let mut out = TaskMutationOutput::state_only(next);
            out.preserve_updated_at = input.preserve_updated_at;
            if let Some(obs) = observation {
                out.observed_code_tree_hash = Some(obs.code_tree_hash);
                out.observed_base_branch_head = Some(obs.current_base_branch_head.clone());
                out.observed_baseline_head = Some(obs.base_head.or(obs.current_base_branch_head));
            }
            Ok(out)
        },
    )
    .await?;

    let message = created_slot
        .lock()
        .ok()
        .and_then(|mut g| g.take())
        .ok_or_else(|| {
            MangosteenError::new(MangosteenErrorCode::ExecutionFailed, "未能创建任务消息")
        })?;
    Ok(AppendTaskMessageResult { state, message })
}

pub async fn remove_task_message(
    root: &Path,
    task_id: &str,
    message_id: &str,
) -> MangosteenResult<TaskState> {
    let msg_id = message_id.to_string();
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        current.messages.retain(|m| m.id != msg_id);
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

#[derive(Debug, Clone)]
pub struct EnqueueTurnInput {
    pub text: String,
    pub mode: TaskInteractionMode,
    pub attachments: Option<Vec<AttachmentMeta>>,
    pub mentions: Option<Vec<TaskFileMention>>,
    pub paste_blocks: Option<Vec<TaskPasteBlock>>,
    pub paste_block_hints: Option<Vec<TaskPasteBlockHint>>,
    pub runner_override: Option<ModelTarget>,
    pub slash_command: Option<SlashCommandKind>,
    pub skill_name: Option<String>,
}

impl EnqueueTurnInput {
    pub fn new(text: impl Into<String>, mode: TaskInteractionMode) -> Self {
        Self {
            text: text.into(),
            mode,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            paste_block_hints: None,
            runner_override: None,
            slash_command: None,
            skill_name: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct EnqueueTurnResult {
    pub state: TaskState,
    pub queued: QueuedTurn,
}

pub async fn enqueue_turn(
    root: &Path,
    task_id: &str,
    input: EnqueueTurnInput,
) -> MangosteenResult<EnqueueTurnResult> {
    let resolved_paste_blocks = if input.paste_blocks.as_ref().is_some_and(|v| !v.is_empty()) {
        sanitize_explicit_paste_blocks(&input.text, input.paste_blocks.as_deref())
    } else if input
        .paste_block_hints
        .as_ref()
        .is_some_and(|v| !v.is_empty())
    {
        resolve_paste_blocks_from_hints(&input.text, input.paste_block_hints.as_deref())
    } else {
        Vec::new()
    };

    let queued_slot: Arc<Mutex<Option<QueuedTurn>>> = Arc::new(Mutex::new(None));
    let queued_slot_inner = Arc::clone(&queued_slot);

    let state = mutate_task(root, task_id, None, move |mut current, now| async move {
        if current.queued_turns.len() >= MAX_QUEUED_TURNS {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("排队消息已达上限（{MAX_QUEUED_TURNS} 条）"),
            ));
        }
        let queued = QueuedTurn {
            id: format!("q-{}", random_hex(4)),
            created_at: now,
            text: input.text,
            mode: input.mode,
            attachments: input.attachments.filter(|v| !v.is_empty()),
            mentions: input.mentions.filter(|v| !v.is_empty()),
            paste_blocks: (!resolved_paste_blocks.is_empty()).then_some(resolved_paste_blocks),
            runner_override: input.runner_override,
            slash_command: input.slash_command,
            skill_name: input.skill_name,
        };
        if let Ok(mut guard) = queued_slot_inner.lock() {
            *guard = Some(queued.clone());
        }
        current.queued_turns.push(queued);
        Ok(TaskMutationOutput::state_only(current))
    })
    .await?;

    let queued = queued_slot
        .lock()
        .ok()
        .and_then(|mut g| g.take())
        .ok_or_else(|| {
            MangosteenError::new(MangosteenErrorCode::ExecutionFailed, "未能入队任务消息")
        })?;
    Ok(EnqueueTurnResult { state, queued })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeekQueuedTurnResult {
    pub status: TaskStatus,
    pub mode: TaskInteractionMode,
    pub turn: Option<QueuedTurn>,
}

pub fn peek_queued_turn(root: &Path, task_id: &str) -> MangosteenResult<PeekQueuedTurnResult> {
    let base = canonical_root(root)?;
    let current = read_task_state(&base, task_id)?;
    Ok(PeekQueuedTurnResult {
        status: current.status,
        mode: current.mode,
        turn: current.queued_turns.into_iter().next(),
    })
}

pub async fn remove_queued_turn(
    root: &Path,
    task_id: &str,
    queued_id: &str,
) -> MangosteenResult<TaskState> {
    let qid = queued_id.to_string();
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        current.queued_turns.retain(|item| item.id != qid);
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

pub async fn clear_queued_turns(root: &Path, task_id: &str) -> MangosteenResult<TaskState> {
    mutate_task(root, task_id, None, |mut current, _now| async move {
        current.queued_turns.clear();
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

pub async fn update_queued_turn(
    root: &Path,
    task_id: &str,
    queued_id: &str,
    text: &str,
) -> MangosteenResult<TaskState> {
    let qid = queued_id.to_string();
    let new_text = text.to_string();
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        for item in &mut current.queued_turns {
            if item.id == qid {
                item.text = new_text.clone();
            }
        }
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

pub async fn save_task_plan(
    root: &Path,
    task_id: &str,
    markdown: &str,
) -> MangosteenResult<TaskState> {
    let md = markdown.to_string();
    mutate_task(root, task_id, None, move |current, _now| async move {
        let mut out = TaskMutationOutput::state_only(current);
        out.plan_markdown = Some(PlanMarkdownPatch::Write(md));
        Ok(out)
    })
    .await
}

pub async fn delete_task_plan(root: &Path, task_id: &str) -> MangosteenResult<TaskState> {
    mutate_task(root, task_id, None, |current, _now| async move {
        let mut out = TaskMutationOutput::state_only(current);
        out.plan_markdown = Some(PlanMarkdownPatch::Delete);
        Ok(out)
    })
    .await
}

// ---------------------------------------------------------------------------
// Runs & provider session cursors
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct UpsertTaskRunOptions {
    pub consume_queued_turn_id: Option<String>,
    pub allocate_dispatch_seq: bool,
    pub expected_revision: Option<u64>,
}

pub async fn upsert_task_run(
    root: &Path,
    task_id: &str,
    run: AgentRunRecord,
    opts: UpsertTaskRunOptions,
) -> MangosteenResult<TaskState> {
    mutate_task(
        root,
        task_id,
        opts.expected_revision,
        move |current, _now| async move {
            let mut next = current.clone();
            if let Some(idx) = next.runs.iter().position(|r| r.id == run.id) {
                next.runs[idx] = run.clone();
            } else {
                next.runs.push(run.clone());
                if next.runs.len() > MAX_AGENT_RUNS {
                    let drop_count = next.runs.len() - MAX_AGENT_RUNS;
                    next.runs.drain(0..drop_count);
                }
            }
            if let Some(ref qid) = opts.consume_queued_turn_id {
                next.queued_turns.retain(|item| &item.id != qid);
            }
            if opts.allocate_dispatch_seq {
                let mut floor = current.next_dispatch_seq.unwrap_or(0);
                for cursor in current.provider_sessions.values() {
                    if let Some(seq) = cursor.dispatch_seq
                        && seq > floor
                    {
                        floor = seq;
                    }
                }
                next.next_dispatch_seq = Some(floor + 1);
            }
            let clears_retried_attention = run
                .review_retry
                .as_ref()
                .and_then(|retry| current.runs.iter().find(|r| r.id == retry.retry_of_run_id))
                .is_some_and(|retried_source| {
                    run.status == RunStatus::Running
                        && current.attention_reason.as_deref().is_some_and(|reason| {
                            !reason.is_empty()
                                && (retried_source.error_summary.as_deref() == Some(reason)
                                    || (retried_source.failure_category
                                        == Some(RunFailureCategory::HubInterrupted)
                                        && reason == HUB_INTERRUPTED_ATTENTION_REASON))
                        })
                });
            if clears_retried_attention {
                next.attention_reason = None;
            }
            Ok(TaskMutationOutput::state_only(next))
        },
    )
    .await
}

#[derive(Debug, Clone, Default)]
pub struct FinalizeRunStartCommitOptions {
    pub child_pid: Option<u32>,
    pub child_identity: Option<String>,
    pub consume_queued_turn_id: Option<String>,
}

pub async fn finalize_run_start_commit(
    root: &Path,
    task_id: &str,
    run_id: &str,
    opts: FinalizeRunStartCommitOptions,
) -> MangosteenResult<()> {
    let has_child_pid = opts.child_pid.is_some_and(|p| p > 0);
    let has_child_identity = opts
        .child_identity
        .as_deref()
        .is_some_and(|s| !s.is_empty());
    let has_consume_qid = opts
        .consume_queued_turn_id
        .as_deref()
        .is_some_and(|s| !s.is_empty());
    if !has_child_pid && !has_child_identity && !has_consume_qid {
        return Ok(());
    }
    let rid = run_id.to_string();
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        if has_child_pid || has_child_identity {
            for r in &mut current.runs {
                if r.id == rid && r.status == RunStatus::Running {
                    if let Some(pid) = opts.child_pid.filter(|&p| p > 0) {
                        r.child_pid = Some(pid);
                    }
                    if let Some(ref ident) = opts.child_identity
                        && !ident.is_empty()
                    {
                        r.child_identity = Some(ident.clone());
                    }
                }
            }
        }
        if let Some(ref qid) = opts.consume_queued_turn_id
            && !qid.is_empty()
        {
            current.queued_turns.retain(|item| &item.id != qid);
        }
        let mut out = TaskMutationOutput::state_only(current);
        out.preserve_updated_at = !has_consume_qid;
        Ok(out)
    })
    .await?;
    Ok(())
}

pub async fn allocate_task_dispatch_seq(root: &Path, task_id: &str) -> MangosteenResult<u64> {
    let allocated = Arc::new(Mutex::new(1u64));
    let allocated_inner = Arc::clone(&allocated);

    mutate_task(root, task_id, None, move |mut current, _now| async move {
        let mut floor = current.next_dispatch_seq.unwrap_or(0);
        for cursor in current.provider_sessions.values() {
            if let Some(seq) = cursor.dispatch_seq
                && seq > floor
            {
                floor = seq;
            }
        }
        let next_seq = floor + 1;
        if let Ok(mut guard) = allocated_inner.lock() {
            *guard = next_seq;
        }
        current.next_dispatch_seq = Some(next_seq);
        let mut out = TaskMutationOutput::state_only(current);
        out.preserve_updated_at = true;
        Ok(out)
    })
    .await?;

    Ok(allocated.lock().map(|g| *g).unwrap_or(1))
}

pub async fn update_task_provider_session(
    root: &Path,
    task_id: &str,
    bucket_key: &str,
    cursor: ProviderSessionCursor,
) -> MangosteenResult<TaskState> {
    let key = bucket_key.to_string();
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        if let Some(prev) = current.provider_sessions.get(&key)
            && let (Some(prev_seq), Some(new_seq)) = (prev.dispatch_seq, cursor.dispatch_seq)
            && new_seq < prev_seq
        {
            return Ok(TaskMutationOutput::state_only(current));
        }
        current.provider_sessions.insert(key, cursor);
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

#[derive(Debug, Clone, Default)]
pub struct ClearProviderSessionsOptions {
    pub compacted_up_to_message_id: Option<Option<String>>,
    pub compacted_files: Option<Option<TaskCompactedFileSet>>,
}

pub async fn clear_task_provider_sessions(
    root: &Path,
    task_id: &str,
    compacted_summary: &str,
    opts: ClearProviderSessionsOptions,
) -> MangosteenResult<TaskState> {
    let summary = compacted_summary.to_string();
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        current.provider_sessions.clear();
        current.compacted_summary = Some(summary);
        if let Some(up_to) = opts.compacted_up_to_message_id {
            current.compacted_up_to_message_id = up_to;
        }
        if let Some(files) = opts.compacted_files {
            current.compacted_files = files;
        }
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

/// Records a native in-session compaction (e.g. Codex `thread/compact/start`):
/// keeps the compacted runtime cursor healthy with `lastSyncedMessageId` advanced past the
/// `/compact` message, clears other stale runtime buckets, and preserves `compactedUpToMessageId`.
pub async fn record_native_compaction_cursor(
    root: &Path,
    task_id: &str,
    preserved_bucket_key: &str,
    updated_cursor: ProviderSessionCursor,
) -> MangosteenResult<TaskState> {
    let key = preserved_bucket_key.to_string();
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        current.provider_sessions.clear();
        current.provider_sessions.insert(key, updated_cursor);
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

pub async fn mark_task_provider_session_unhealthy(
    root: &Path,
    task_id: &str,
    bucket_key: &str,
) -> MangosteenResult<TaskState> {
    let key = bucket_key.to_string();
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        if let Some(existing) = current.provider_sessions.get_mut(&key)
            && existing.healthy
        {
            existing.healthy = false;
        }
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

// ---------------------------------------------------------------------------
// Checks, reviews, and finding dispositions
// ---------------------------------------------------------------------------

pub async fn record_task_checks(
    root: &Path,
    task_id: &str,
    snapshot: TaskChecksSnapshot,
    diff_stats: Option<TaskDiffStats>,
) -> MangosteenResult<TaskState> {
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        let obs_tree = snapshot
            .code_tree_hash
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| Some(s.to_string()));
        let obs_base = snapshot
            .base_branch_head
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| Some(s.to_string()));
        current.latest_checks = Some(snapshot);
        let mut out = TaskMutationOutput::state_only(current);
        out.diff_stats = diff_stats;
        out.observed_code_tree_hash = obs_tree;
        out.observed_base_branch_head = obs_base;
        Ok(out)
    })
    .await
}

pub async fn record_task_review(
    root: &Path,
    task_id: &str,
    report: ReviewReport,
) -> MangosteenResult<TaskState> {
    if report.evidence.is_some() {
        let text = if !report.markdown.is_empty() {
            report.markdown.clone()
        } else {
            report.summary.clone()
        };
        let mut input = AppendTaskMessageInput::new(TaskMessageRole::Reviewer, text);
        input.review_report = Some(report);
        let res = append_task_message(root, task_id, input, None).await?;
        return Ok(res.state);
    }
    mutate_task(root, task_id, None, move |mut current, _now| async move {
        if current
            .latest_review
            .as_ref()
            .and_then(|r| r.evidence.as_ref())
            .is_none()
        {
            current.latest_review = Some(report);
        }
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

#[derive(Debug, Clone)]
pub struct UpdateReviewFindingDispositionInput {
    pub message_id: Option<String>,
    pub review_id: Option<String>,
    pub finding_id: String,
    pub finding_index: Option<usize>,
    pub disposition: ReviewFindingDisposition,
    pub reason: Option<String>,
}

fn apply_finding_disposition(
    findings: Option<&[ReviewFinding]>,
    finding_id: &str,
    finding_index: Option<usize>,
    disposition: ReviewFindingDisposition,
    reason: Option<&str>,
    now: i64,
) -> (Vec<ReviewFinding>, bool) {
    let Some(findings) = findings else {
        return (Vec::new(), false);
    };
    if findings.is_empty() {
        return (Vec::new(), false);
    }
    let idx = match finding_index {
        Some(i) if i < findings.len() && findings[i].id == finding_id => Some(i),
        _ => findings.iter().position(|f| f.id == finding_id),
    };
    let Some(idx) = idx else {
        return (findings.to_vec(), false);
    };

    let mut next_findings = findings.to_vec();
    let target = &mut next_findings[idx];
    match disposition {
        ReviewFindingDisposition::Waived => {
            target.disposition = Some(ReviewFindingDisposition::Waived);
            target.waived_at = Some(now);
            target.waived_reason = reason
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| sanitize_output(s, 400).text);
        }
        ReviewFindingDisposition::Open => {
            target.disposition = None;
            target.waived_reason = None;
            target.waived_at = None;
        }
    }
    (next_findings, true)
}

pub async fn update_review_finding_disposition(
    root: &Path,
    task_id: &str,
    input: UpdateReviewFindingDispositionInput,
) -> MangosteenResult<TaskState> {
    let finding_id = input.finding_id.trim().to_string();
    if finding_id.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "缺少审查问题 ID",
        ));
    }

    mutate_task(root, task_id, None, move |mut current, now| async move {
        let requested_message_id = input
            .message_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let requested_review_id = input
            .review_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let target_review_id = if let Some(ref msg_id) = requested_message_id {
            let matched = current.messages.iter().find(|m| &m.id == msg_id);
            let Some(msg) = matched
                .filter(|m| m.role == TaskMessageRole::Reviewer && m.review_report.is_some())
            else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    format!("未找到对应的审查消息：{msg_id}"),
                ));
            };
            let report = msg.review_report.as_ref().expect("checked is_some");
            if let Some(ref req_rev) = requested_review_id
                && &report.id != req_rev
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "messageId 与 reviewId 指向不同的审查报告",
                ));
            }
            report.id.clone()
        } else if let Some(req_rev) = requested_review_id {
            req_rev
        } else if let Some(ref latest) = current.latest_review {
            latest.id.clone()
        } else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                "任务尚无审查报告",
            ));
        };

        let mut matched_any = false;
        for msg in &mut current.messages {
            if msg.role != TaskMessageRole::Reviewer {
                continue;
            }
            if let Some(ref mut report) = msg.review_report
                && report.id == target_review_id
            {
                let (updated, changed) = apply_finding_disposition(
                    report.findings.as_deref(),
                    &finding_id,
                    input.finding_index,
                    input.disposition,
                    input.reason.as_deref(),
                    now,
                );
                if changed {
                    matched_any = true;
                    report.findings = Some(updated);
                }
            }
        }

        if let Some(ref mut latest) = current.latest_review
            && latest.id == target_review_id
        {
            let (updated, changed) = apply_finding_disposition(
                latest.findings.as_deref(),
                &finding_id,
                input.finding_index,
                input.disposition,
                input.reason.as_deref(),
                now,
            );
            if changed {
                matched_any = true;
                latest.findings = Some(updated);
            }
        }

        if !matched_any {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("未找到审查问题：{finding_id}"),
            ));
        }

        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

// ---------------------------------------------------------------------------
// Delivery, close, reopen, delete, promotion, and handoff links
// ---------------------------------------------------------------------------

pub type ClearAttentionPredicate = Box<dyn Fn(Option<&str>) -> bool + Send + Sync>;

#[derive(Default)]
pub enum ClearAttentionRule {
    #[default]
    Never,
    Always,
    When(ClearAttentionPredicate),
}

impl ClearAttentionRule {
    pub fn always() -> Self {
        Self::Always
    }

    pub fn never() -> Self {
        Self::Never
    }

    pub fn when<F>(predicate: F) -> Self
    where
        F: Fn(Option<&str>) -> bool + Send + Sync + 'static,
    {
        Self::When(Box::new(predicate))
    }

    fn should_clear(&self, current_reason: Option<&str>) -> bool {
        match self {
            Self::Never => false,
            Self::Always => true,
            Self::When(f) => f(current_reason),
        }
    }
}

#[derive(Default)]
pub struct RecordTaskDeliveryOptions {
    pub close_task: bool,
    pub clear_worktree: bool,
    pub clear_attention: ClearAttentionRule,
    pub preserve_branch: Option<bool>,
    pub preserve_updated_at: bool,
    pub advance_base_head: Option<String>,
    pub diff_stats: Option<TaskDiffStats>,
}

pub async fn record_task_delivery(
    root: &Path,
    task_id: &str,
    delivery: TaskDeliveryState,
    opts: RecordTaskDeliveryOptions,
) -> MangosteenResult<TaskState> {
    let close_task_flag = opts.close_task;
    let state = mutate_task(root, task_id, None, move |mut current, now| async move {
        let keep_branch = opts.preserve_branch == Some(true)
            || (opts.preserve_branch != Some(false)
                && (current.worktree.branch_mode == Some(TaskBranchMode::Attach)
                    || current.worktree.branch_owned == Some(false)));

        let advance_head = opts.advance_base_head.filter(|s| !s.is_empty());
        if opts.clear_worktree {
            current.worktree.path = None;
            if !keep_branch {
                current.worktree.branch = None;
            }
            if let Some(h) = advance_head {
                current.worktree.base_head = Some(h);
            }
        } else if let Some(h) = advance_head {
            current.worktree.base_head = Some(h);
        }

        let should_clear_attention = !opts.close_task
            && opts
                .clear_attention
                .should_clear(current.attention_reason.as_deref());
        let delivered_new_tree = !opts.close_task
            && !opts.clear_worktree
            && delivery
                .code_tree_hash
                .as_deref()
                .is_some_and(|s| !s.is_empty())
            && (current.delivery.as_ref().map(|d| d.delivered_at) != Some(delivery.delivered_at)
                || current
                    .delivery
                    .as_ref()
                    .and_then(|d| d.code_tree_hash.as_deref())
                    != delivery.code_tree_hash.as_deref());

        let delivered_tree_hash = delivery.code_tree_hash.clone();
        current.delivery = Some(delivery);
        if opts.close_task {
            current.status = TaskStatus::Closed;
            current.closed_at = Some(now);
            current.attention_reason = None;
        } else if should_clear_attention {
            current.attention_reason = None;
        }

        let mut out = TaskMutationOutput::state_only(current);
        out.preserve_updated_at = opts.preserve_updated_at;
        if opts.close_task || opts.clear_worktree {
            out.observed_code_tree_hash = Some(None);
            out.observed_base_branch_head = Some(None);
        } else if delivered_new_tree {
            out.observed_code_tree_hash = Some(delivered_tree_hash);
        }
        out.diff_stats = opts
            .diff_stats
            .or_else(|| opts.clear_worktree.then_some(TaskDiffStats::default()));
        Ok(out)
    })
    .await?;

    if close_task_flag {
        let base = canonical_root(root)?;
        if !is_general_workspace(&base) {
            // Preserve `checkpoints/` and `rewind-backups/` so reopening a closed task retains Rewind across git gc.
            delete_git_refs_with_prefix_sync(
                &base,
                &format!("refs/mangosteen/run-checkpoints/{task_id}/"),
            );
            delete_git_refs_with_prefix_sync(&base, &format!("refs/mangosteen/reviews/{task_id}/"));
        }
    }
    Ok(state)
}

pub async fn close_task(root: &Path, task_id: &str) -> MangosteenResult<TaskState> {
    let state = mutate_task(root, task_id, None, |mut current, now| async move {
        current.status = TaskStatus::Closed;
        current.closed_at = Some(now);
        current.attention_reason = None;
        current.queued_turns.clear();
        Ok(TaskMutationOutput::state_only(current))
    })
    .await?;

    let base = canonical_root(root)?;
    if !is_general_workspace(&base) {
        // Preserve `checkpoints/` and `rewind-backups/` until permanent `delete_task` so reopenable tasks keep Rewind.
        delete_git_refs_with_prefix_sync(
            &base,
            &format!("refs/mangosteen/run-checkpoints/{task_id}/"),
        );
        delete_git_refs_with_prefix_sync(&base, &format!("refs/mangosteen/reviews/{task_id}/"));
    }
    Ok(state)
}

fn sanitize_promotion_field(raw: &str, fallback: &str, max_bytes: usize) -> String {
    let stripped: String = raw
        .chars()
        .filter(|&c| {
            let cp = c as u32;
            !(cp <= 0x08 || cp == 0x0b || cp == 0x0c || (0x0e..=0x1f).contains(&cp) || cp == 0x7f)
        })
        .collect();
    let collapsed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    let base = if collapsed.is_empty() {
        fallback.to_string()
    } else {
        collapsed
    };
    if base.len() <= max_bytes {
        return base;
    }
    let (head, _) = truncate_utf8(&base, max_bytes.saturating_sub(3));
    format!("{}...", head.trim_end())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskPromotionCloseSkippedReason {
    Running,
    QueuedTurns,
    StaleRevision,
    SizeLimit,
}

#[derive(Debug, Clone, Default)]
pub struct RecordTaskPromotionInput {
    pub profile_id: Option<String>,
    pub project_id: String,
    pub project_name: String,
    pub target_task_id: String,
    pub target_task_title: String,
    pub close_source: bool,
    pub expected_source_revision: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct RecordTaskPromotionResult {
    pub state: TaskState,
    pub record: TaskPromotionRecord,
    pub closed_now: bool,
    pub close_skipped_reason: Option<TaskPromotionCloseSkippedReason>,
}

pub async fn record_task_promotion(
    root: &Path,
    task_id: &str,
    input: RecordTaskPromotionInput,
) -> MangosteenResult<RecordTaskPromotionResult> {
    assert_task_id(&input.target_task_id)?;
    let profile_id = input
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| sanitize_promotion_field(s, "profile", 256));
    let project_id = sanitize_promotion_field(&input.project_id, "project", 256);
    let project_name = sanitize_promotion_field(&input.project_name, &project_id, 200);
    let task_title = sanitize_promotion_field(&input.target_task_title, "转入任务", 200);
    let target_task_id = input.target_task_id;
    let close_source = input.close_source;
    let expected_source_revision = input.expected_source_revision;

    struct PromotionCapture {
        record: Option<TaskPromotionRecord>,
        closed_now: bool,
        close_skipped_reason: Option<TaskPromotionCloseSkippedReason>,
    }

    let capture = Arc::new(Mutex::new(PromotionCapture {
        record: None,
        closed_now: false,
        close_skipped_reason: None,
    }));

    let attempt_write = |include_notice: bool| {
        let profile_id = profile_id.clone();
        let project_id = project_id.clone();
        let project_name = project_name.clone();
        let target_task_id = target_task_id.clone();
        let task_title = task_title.clone();
        let capture = Arc::clone(&capture);
        async move {
            mutate_task(root, task_id, None, move |mut current, now| async move {
                let existing = current.promoted_to.clone().unwrap_or_default();
                let same_target = |item: &TaskPromotionRecord| {
                    item.profile_id == profile_id
                        && item.project_id == project_id
                        && item.task_id == target_task_id
                };
                let existing_promoted_at = existing
                    .iter()
                    .find(|item| same_target(item))
                    .map(|item| item.promoted_at);
                let created_record = TaskPromotionRecord {
                    profile_id: profile_id.clone(),
                    project_id: project_id.clone(),
                    project_name: project_name.clone(),
                    task_id: target_task_id.clone(),
                    task_title: task_title.clone(),
                    promoted_at: existing_promoted_at.unwrap_or(now),
                };
                let mut promoted_to: Vec<TaskPromotionRecord> = existing
                    .into_iter()
                    .filter(|item| !same_target(item))
                    .collect();
                promoted_to.push(created_record.clone());
                promoted_to.sort_by_key(|a| a.promoted_at);
                if promoted_to.len() > 50 {
                    let drop_count = promoted_to.len() - 50;
                    promoted_to.drain(0..drop_count);
                }

                let can_close = close_source && current.status != TaskStatus::Closed;
                let stale_revision = can_close
                    && expected_source_revision.is_some_and(|exp| current.revision != exp);
                let has_queued_turns =
                    can_close && !stale_revision && !current.queued_turns.is_empty();
                let should_close = can_close && !stale_revision && !has_queued_turns;

                if let Ok(mut guard) = capture.lock() {
                    guard.record = Some(created_record);
                    guard.closed_now = should_close;
                    guard.close_skipped_reason = if stale_revision {
                        Some(TaskPromotionCloseSkippedReason::StaleRevision)
                    } else if has_queued_turns {
                        Some(TaskPromotionCloseSkippedReason::QueuedTurns)
                    } else {
                        None
                    };
                }

                if include_notice {
                    let notice_text = if should_close {
                        format!(
                            "已转入项目「{project_name}」的任务「{task_title}」，当前通用会话已关闭归档。"
                        )
                    } else if stale_revision {
                        format!(
                            "已转入项目「{project_name}」的任务「{task_title}」（转入期间会话内容已变更，原会话保持打开）。"
                        )
                    } else if has_queued_turns {
                        format!(
                            "已转入项目「{project_name}」的任务「{task_title}」（当前存在待执行指令，原会话保持打开）。"
                        )
                    } else {
                        format!("已转入项目「{project_name}」的任务「{task_title}」。")
                    };
                    current.messages.push(TaskMessage {
                        delegation: None,
                        id: format!("msg-{}", random_hex(5)),
                        role: TaskMessageRole::System,
                        at: now,
                        text: notice_text,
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
                    });
                    current.messages = trim_task_messages(current.messages);
                }

                current.promoted_to = Some(promoted_to);
                if should_close {
                    current.status = TaskStatus::Closed;
                    current.closed_at = Some(now);
                    current.attention_reason = None;
                    current.queued_turns.clear();
                }
                Ok(TaskMutationOutput::state_only(current))
            })
            .await
        }
    };

    match attempt_write(true).await {
        Ok(state) => {
            let guard = capture.lock().expect("capture lock");
            return Ok(RecordTaskPromotionResult {
                state,
                record: guard.record.clone().expect("record populated"),
                closed_now: guard.closed_now,
                close_skipped_reason: guard.close_skipped_reason,
            });
        }
        Err(err) if err.code == MangosteenErrorCode::PayloadTooLarge => {}
        Err(err) => return Err(err),
    }

    // Fallback when task.json is near the 2 MiB ceiling: omit optional system notice first;
    // if even promotedTo + close still exceeds MAX_TASK_BYTES, keep the original record readable intact.
    match attempt_write(false).await {
        Ok(state) => {
            let guard = capture.lock().expect("capture lock");
            Ok(RecordTaskPromotionResult {
                state,
                record: guard.record.clone().expect("record populated"),
                closed_now: guard.closed_now,
                close_skipped_reason: guard.close_skipped_reason,
            })
        }
        Err(err) if err.code == MangosteenErrorCode::PayloadTooLarge => {
            let current = read_task_state(root, task_id)?;
            let fallback_record = capture
                .lock()
                .ok()
                .and_then(|g| g.record.clone())
                .unwrap_or(TaskPromotionRecord {
                    profile_id,
                    project_id,
                    project_name,
                    task_id: target_task_id,
                    task_title,
                    promoted_at: now_millis_i64(),
                });
            Ok(RecordTaskPromotionResult {
                state: current,
                record: fallback_record,
                closed_now: false,
                close_skipped_reason: Some(TaskPromotionCloseSkippedReason::SizeLimit),
            })
        }
        Err(err) => Err(err),
    }
}

#[derive(Debug, Clone)]
pub struct RecordTaskHandoffLinkInput {
    pub task_id: String,
    pub task_title: String,
    pub handed_off_at: Option<i64>,
    pub close_source: bool,
}

#[derive(Debug, Clone)]
pub struct RecordTaskHandoffLinkResult {
    pub state: TaskState,
    pub record: TaskHandoffTarget,
    pub closed_now: bool,
    pub close_skipped_reason: Option<TaskPromotionCloseSkippedReason>,
}

pub async fn record_task_handoff_link(
    root: &Path,
    source_task_id: &str,
    target: RecordTaskHandoffLinkInput,
) -> MangosteenResult<RecordTaskHandoffLinkResult> {
    assert_task_id(source_task_id)?;
    assert_task_id(&target.task_id)?;
    let task_title = sanitize_promotion_field(&target.task_title, "交接任务", 200);
    let target_task_id = target.task_id;
    let target_handed_off_at = target.handed_off_at;
    let close_source = target.close_source;

    struct HandoffCapture {
        record: Option<TaskHandoffTarget>,
        closed_now: bool,
        close_skipped_reason: Option<TaskPromotionCloseSkippedReason>,
    }

    let capture = Arc::new(Mutex::new(HandoffCapture {
        record: None,
        closed_now: false,
        close_skipped_reason: None,
    }));

    let attempt_write = |include_notice: bool| {
        let target_task_id = target_task_id.clone();
        let task_title = task_title.clone();
        let capture = Arc::clone(&capture);
        async move {
            mutate_task(root, source_task_id, None, move |mut current, now| async move {
                let existing = current.handed_off_to.clone().unwrap_or_default();
                let existing_at = existing
                    .iter()
                    .find(|item| item.task_id == target_task_id)
                    .map(|item| item.handed_off_at);
                let created_record = TaskHandoffTarget {
                    task_id: target_task_id.clone(),
                    task_title: task_title.clone(),
                    handed_off_at: existing_at.or(target_handed_off_at).unwrap_or(now),
                };
                let mut handed_off_to: Vec<TaskHandoffTarget> = existing
                    .into_iter()
                    .filter(|item| item.task_id != target_task_id)
                    .collect();
                handed_off_to.push(created_record.clone());
                handed_off_to.sort_by_key(|a| a.handed_off_at);
                if handed_off_to.len() > 50 {
                    let drop_count = handed_off_to.len() - 50;
                    handed_off_to.drain(0..drop_count);
                }

                let can_close = close_source && current.status != TaskStatus::Closed;
                let has_queued_turns = can_close && !current.queued_turns.is_empty();
                let should_close = can_close && !has_queued_turns;

                if let Ok(mut guard) = capture.lock() {
                    guard.record = Some(created_record);
                    guard.closed_now = should_close;
                    guard.close_skipped_reason =
                        has_queued_turns.then_some(TaskPromotionCloseSkippedReason::QueuedTurns);
                }

                if include_notice {
                    let notice_text = if should_close {
                        format!("已交接至新任务「{task_title}」，当前任务已关闭归档。")
                    } else if has_queued_turns {
                        format!("已交接至新任务「{task_title}」（当前存在待执行指令，原任务保持打开）。")
                    } else {
                        format!("已交接至新任务「{task_title}」。")
                    };
                    current.messages.push(TaskMessage {
                        delegation: None,
                        id: format!("msg-{}", random_hex(5)),
                        role: TaskMessageRole::System,
                        at: now,
                        text: notice_text,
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
                    });
                    current.messages = trim_task_messages(current.messages);
                }

                current.handed_off_to = Some(handed_off_to);
                if should_close {
                    current.status = TaskStatus::Closed;
                    current.closed_at = Some(now);
                    current.attention_reason = None;
                    current.queued_turns.clear();
                }
                Ok(TaskMutationOutput::state_only(current))
            })
            .await
        }
    };

    let cleanup_if_closed = |closed_now: bool| -> MangosteenResult<()> {
        if closed_now {
            let base = canonical_root(root)?;
            if !is_general_workspace(&base) {
                delete_git_refs_with_prefix_sync(
                    &base,
                    &format!("refs/mangosteen/run-checkpoints/{source_task_id}/"),
                );
                delete_git_refs_with_prefix_sync(
                    &base,
                    &format!("refs/mangosteen/reviews/{source_task_id}/"),
                );
            }
        }
        Ok(())
    };

    match attempt_write(true).await {
        Ok(state) => {
            let (record, closed_now, close_skipped_reason) = {
                let guard = capture.lock().expect("capture lock");
                (
                    guard.record.clone().expect("record populated"),
                    guard.closed_now,
                    guard.close_skipped_reason,
                )
            };
            cleanup_if_closed(closed_now)?;
            return Ok(RecordTaskHandoffLinkResult {
                state,
                record,
                closed_now,
                close_skipped_reason,
            });
        }
        Err(err) if err.code == MangosteenErrorCode::PayloadTooLarge => {}
        Err(err) => return Err(err),
    }

    match attempt_write(false).await {
        Ok(state) => {
            let (record, closed_now, close_skipped_reason) = {
                let guard = capture.lock().expect("capture lock");
                (
                    guard.record.clone().expect("record populated"),
                    guard.closed_now,
                    guard.close_skipped_reason,
                )
            };
            cleanup_if_closed(closed_now)?;
            Ok(RecordTaskHandoffLinkResult {
                state,
                record,
                closed_now,
                close_skipped_reason,
            })
        }
        Err(err) if err.code == MangosteenErrorCode::PayloadTooLarge => {
            let current = read_task_state(root, source_task_id)?;
            let fallback_record = capture
                .lock()
                .ok()
                .and_then(|g| g.record.clone())
                .unwrap_or(TaskHandoffTarget {
                    task_id: target_task_id,
                    task_title,
                    handed_off_at: target_handed_off_at.unwrap_or_else(now_millis_i64),
                });
            Ok(RecordTaskHandoffLinkResult {
                state: current,
                record: fallback_record,
                closed_now: false,
                close_skipped_reason: Some(TaskPromotionCloseSkippedReason::SizeLimit),
            })
        }
        Err(err) => Err(err),
    }
}

pub async fn reopen_task(root: &Path, task_id: &str) -> MangosteenResult<TaskState> {
    mutate_task(root, task_id, None, |mut current, _now| async move {
        current.status = TaskStatus::Open;
        current.closed_at = None;
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

pub async fn delete_task(root: &Path, task_id: &str) -> MangosteenResult<()> {
    delete_task_with_scratch_cleanup(root, task_id, None).await
}

pub async fn delete_task_in_hub(
    hub_dir: &Path,
    root: &Path,
    task_id: &str,
) -> MangosteenResult<()> {
    delete_task_with_scratch_cleanup(root, task_id, Some(hub_dir)).await
}

async fn delete_task_with_scratch_cleanup(
    root: &Path,
    task_id: &str,
    hub_dir: Option<&Path>,
) -> MangosteenResult<()> {
    let base = canonical_root(root)?;
    let is_general = is_general_workspace(&base);
    delete_task_record(&base, task_id).await?;
    if is_general {
        match hub_dir {
            Some(dir) => remove_general_task_scratch_dir_in_hub(dir, task_id),
            None => remove_general_task_scratch_dir(task_id),
        }
    } else {
        delete_git_refs_with_prefix_sync(&base, &format!("refs/mangosteen/checkpoints/{task_id}/"));
        delete_git_refs_with_prefix_sync(
            &base,
            &format!("refs/mangosteen/run-checkpoints/{task_id}/"),
        );
        delete_git_refs_with_prefix_sync(&base, &format!("refs/mangosteen/reviews/{task_id}/"));
        delete_git_refs_with_prefix_sync(
            &base,
            &format!("refs/mangosteen/rewind-backups/{task_id}/"),
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Attachments & code root files
// ---------------------------------------------------------------------------

pub async fn claim_task_attachments(
    root: &Path,
    task_id: &str,
    staged_ids: &[String],
) -> MangosteenResult<Vec<AttachmentMeta>> {
    claim_task_attachments_inner(None, root, task_id, staged_ids).await
}

pub async fn claim_task_attachments_in_hub(
    hub_dir: &Path,
    root: &Path,
    task_id: &str,
    staged_ids: &[String],
) -> MangosteenResult<Vec<AttachmentMeta>> {
    claim_task_attachments_inner(Some(hub_dir), root, task_id, staged_ids).await
}

async fn claim_task_attachments_inner(
    hub_dir: Option<&Path>,
    root: &Path,
    task_id: &str,
    staged_ids: &[String],
) -> MangosteenResult<Vec<AttachmentMeta>> {
    if staged_ids.is_empty() {
        return Ok(Vec::new());
    }
    let base = canonical_root(root)?;
    let dest_dir = task_attachments_dir(&base, task_id)?;
    let claimed = match hub_dir {
        Some(dir) => claim_attachments_in_hub(dir, staged_ids, &dest_dir, &[])?,
        None => claim_attachments(staged_ids, &dest_dir, &[])?,
    };
    let claimed_for_closure = claimed.clone();
    mutate_task(&base, task_id, None, move |mut current, _now| async move {
        let existing_ids: HashSet<String> =
            current.attachments.iter().map(|a| a.id.clone()).collect();
        for att in claimed_for_closure {
            if !existing_ids.contains(&att.id) {
                current.attachments.push(att);
            }
        }
        Ok(TaskMutationOutput::state_only(current))
    })
    .await?;
    Ok(claimed)
}

#[derive(Debug, Clone)]
pub struct GeneratedAttachmentInput {
    pub name: String,
    pub bytes: Vec<u8>,
    pub caption: Option<String>,
}

/// Archives agent-generated raster media into the task attachments directory:
/// - caps per-turn batch at `MAX_ATTACHMENTS_PER_ITEM` and task-level total at `MAX_TASK_ATTACHMENTS`;
/// - deduplicates by SHA-256 against existing task attachments.
pub async fn ingest_task_generated_attachments(
    root: &Path,
    task_id: &str,
    inputs: &[GeneratedAttachmentInput],
) -> MangosteenResult<Vec<AttachmentMeta>> {
    if inputs.is_empty() {
        return Ok(Vec::new());
    }
    let base = canonical_root(root)?;
    let dest_dir = task_attachments_dir(&base, task_id)?;
    let inputs_owned = inputs.to_vec();
    let ingested_slot: Arc<Mutex<Vec<AttachmentMeta>>> = Arc::new(Mutex::new(Vec::new()));
    let ingested_slot_inner = Arc::clone(&ingested_slot);

    mutate_task(&base, task_id, None, move |current, _now| async move {
        let mut next_attachments = current.attachments.clone();
        let mut seen_ids: HashSet<String> = next_attachments.iter().map(|a| a.id.clone()).collect();
        let mut batch_seen_ids: HashSet<String> = HashSet::new();
        let mut ingested: Vec<AttachmentMeta> = Vec::new();

        for item in &inputs_owned {
            if ingested.len() >= MAX_ATTACHMENTS_PER_ITEM {
                break;
            }
            let stored = store_direct_attachment(
                &dest_dir,
                StoreDirectAttachmentInput {
                    name: &item.name,
                    bytes: &item.bytes,
                    source: Some(AttachmentSource::Assistant),
                    caption: item.caption.as_deref(),
                    existing: &next_attachments,
                    require_raster_image: true,
                    allow_create: next_attachments.len() < MAX_TASK_ATTACHMENTS,
                },
            );
            if let Ok(stored) = stored {
                if !seen_ids.contains(&stored.meta.id) {
                    seen_ids.insert(stored.meta.id.clone());
                    next_attachments.push(stored.meta.clone());
                } else if stored.meta.caption.is_some()
                    && let Some(slot) = next_attachments.iter_mut().find(|a| a.id == stored.meta.id)
                    && slot.caption.is_none()
                {
                    *slot = stored.meta.clone();
                }
                if batch_seen_ids.insert(stored.meta.id.clone()) {
                    ingested.push(stored.meta);
                }
            }
        }

        let unchanged = next_attachments.len() == current.attachments.len()
            && ingested.iter().all(|m| {
                current
                    .attachments
                    .iter()
                    .any(|c| c.id == m.id && c.caption == m.caption)
            });

        if let Ok(mut guard) = ingested_slot_inner.lock() {
            *guard = ingested;
        }

        if unchanged {
            let mut out = TaskMutationOutput::state_only(current);
            out.preserve_updated_at = true;
            return Ok(out);
        }
        let mut next = current;
        next.attachments = next_attachments;
        Ok(TaskMutationOutput::state_only(next))
    })
    .await?;

    let ingested = ingested_slot
        .lock()
        .map(|mut g| std::mem::take(&mut *g))
        .unwrap_or_default();
    Ok(ingested)
}

pub fn serve_task_attachment(
    root: &Path,
    task_id: &str,
    attachment_id: &str,
) -> MangosteenResult<ServedAttachment> {
    let base = canonical_root(root)?;
    let state = read_task_state(&base, task_id)?;
    let mut all_metas = state.attachments;
    for msg in state.messages {
        if let Some(atts) = msg.attachments {
            all_metas.extend(atts);
        }
    }
    read_attachment_for_serve(
        &task_attachments_dir(&base, task_id)?,
        attachment_id,
        &all_metas,
    )
}

pub async fn delete_task_attachment(
    root: &Path,
    task_id: &str,
    attachment_id: &str,
) -> MangosteenResult<TaskState> {
    let base = canonical_root(root)?;
    let att_dir = task_attachments_dir(&base, task_id)?;
    let att_id = attachment_id.to_string();
    mutate_task(&base, task_id, None, move |mut current, _now| async move {
        let referenced_by_messages = current.messages.iter().any(|m| {
            m.attachments
                .as_deref()
                .is_some_and(|atts| atts.iter().any(|a| a.id == att_id))
        });
        let remaining = remove_attachment(
            &att_dir,
            &att_id,
            &current.attachments,
            referenced_by_messages,
        )?;
        current.attachments = remaining;
        Ok(TaskMutationOutput::state_only(current))
    })
    .await
}

fn walk_code_root_files(dir: &Path, rel_prefix: &str, q: &str, out: &mut Vec<String>) {
    if out.len() >= MAX_LIST_CODE_ROOT_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_LIST_CODE_ROOT_FILES {
            return;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if ft.is_dir() {
            if CODE_ROOT_IGNORE_DIRS.contains(&name.as_str()) {
                continue;
            }
            let next_prefix = if rel_prefix.is_empty() {
                name
            } else {
                format!("{rel_prefix}/{name}")
            };
            walk_code_root_files(&entry.path(), &next_prefix, q, out);
        } else if ft.is_file() {
            let rel = if rel_prefix.is_empty() {
                name
            } else {
                format!("{rel_prefix}/{name}")
            };
            if q.is_empty() || rel.to_lowercase().contains(q) {
                out.push(rel);
            }
        }
    }
}

pub fn list_code_root_files(
    code_root: &Path,
    query: &str,
    limit: usize,
) -> MangosteenResult<Vec<String>> {
    let base = canonical_root(code_root)?;
    let q = query.trim().to_lowercase();
    let mut out: Vec<String> = Vec::new();

    // Fast path for Git repositories: delegate traversal & .gitignore filtering to `git ls-files`.
    let mut listed_via_git = false;
    let mut cmd = StdCommand::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    if let Ok(output) = cmd
        .arg("-C")
        .arg(&base)
        .args([
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        && output.status.success()
        && output.stdout.len() <= MAX_GIT_LS_FILES_BYTES
    {
        listed_via_git = true;
        let text = String::from_utf8_lossy(&output.stdout);
        for rel in text.split('\0') {
            if rel.is_empty() {
                continue;
            }
            let first_seg = rel.split('/').next().unwrap_or("");
            if CODE_ROOT_IGNORE_DIRS.contains(&first_seg) {
                continue;
            }
            if q.is_empty() || rel.to_lowercase().contains(&q) {
                if !base.join(rel).exists() {
                    continue;
                }
                out.push(rel.to_string());
                if out.len() >= MAX_LIST_CODE_ROOT_FILES {
                    break;
                }
            }
        }
    }

    if !listed_via_git {
        walk_code_root_files(&base, "", &q, &mut out);
    }

    out.sort_by(|a, b| {
        if !q.is_empty() {
            let a_base = a.rsplit(['/', '\\']).next().unwrap_or(a).to_lowercase();
            let b_base = b.rsplit(['/', '\\']).next().unwrap_or(b).to_lowercase();
            let a_rank = if a_base.starts_with(&q) {
                0u8
            } else if a_base.contains(&q) {
                1u8
            } else {
                2u8
            };
            let b_rank = if b_base.starts_with(&q) {
                0u8
            } else if b_base.contains(&q) {
                1u8
            } else {
                2u8
            };
            let rank_ord = a_rank.cmp(&b_rank);
            if rank_ord != Ordering::Equal {
                return rank_ord;
            }
        }
        a.encode_utf16()
            .count()
            .cmp(&b.encode_utf16().count())
            .then_with(|| a.cmp(b))
    });
    out.truncate(limit);
    Ok(out)
}

pub fn make_run_id() -> String {
    let ts = encode_base36(now_millis_i64().max(0) as u64);
    let uuid = Uuid::new_v4().to_string();
    format!("run-{ts}-{}", &uuid[..6])
}
