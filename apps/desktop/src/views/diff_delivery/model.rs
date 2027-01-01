//! Pure-Rust headless viewmodels and state machines for the Right Inspector Panel,
//! Diff Review, Checks, Context, Delivery, Rewind, Handoff, and Promote views.
//!
//! Compiles cleanly with `--no-default-features` (no GPUI dependency) so every business rule,
//! WebView visibility transition, prompt compiler, and form validator is headlessly testable.

use std::collections::HashSet;

use mgs_core::prompts::{
    format_check_fix_prompt, format_review_fix_prompt, is_failed_check_result,
};
use mgs_protocol::{
    CascadeSyncItemResult, ChangedFile, CheckOutcome, CommitInfo, DeliverySuggestSource,
    DiffFilesScope, GitObservation, ReviewFinding, ReviewFindingDisposition, ReviewFindingSeverity,
    ReviewReport, ReviewVerdict, TaskCheckResult, TaskChecksSnapshot, TaskDiffStats,
    TaskRewindMode, TaskRewindPreview, resolve_effective_review_verdict,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::state::{DiffReviewComment, RewindExecuteRequest, RightPanelTab};

/// Maximum characters rendered in an expanded bounded check stdout/stderr log viewer.
pub const MAX_CHECK_LOG_VIEW_CHARS: usize = 16_000;

/// Maximum characters included per inline diff snippet in compiled review comment prompts
/// (parity with `src/web/lib/diffComments.ts`).
pub const MAX_DIFF_COMMENT_SNIPPET_CHARS: usize = 180;

// ============================================================================
// Modal Kind & Native WebView Visibility State Machine
// ============================================================================

/// Delivery modal action mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryActionMode {
    #[default]
    Merge,
    Commit,
    Pr,
    Push,
    SyncPr,
}

impl DeliveryActionMode {
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Merge => "合入目标分支",
            Self::Commit => "整理提交分支",
            Self::Pr => "创建 / 更新 PR",
            Self::Push => "推送远端",
            Self::SyncPr => "同步 PR 状态",
        }
    }
}

/// Modal dialogs owned by [`super::RightInspectorPanel`] (exported for `desktop-shell-views`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeDialogKind {
    Delivery(DeliveryActionMode),
    Rewind { message_id: Option<String> },
    Handoff,
    Promote,
}

/// Pure visibility state machine controlling `SandboxPreviewView::set_visible(...)`.
///
/// Native OS WebViews (especially Windows WebView2) float above GPUI layers unless explicitly
/// hidden. This state machine guarantees the WebView is visible **if and only if**:
/// 1. The right inspector panel itself is visible (`panel_visible == true`), AND
/// 2. The active right-panel tab is `RightPanelTab::SandboxPreview`, AND
/// 3. No local code dialog (`Delivery`/`Rewind`/`Handoff`/`Promote`) is open, AND
/// 4. No external shell modal (`GlobalSearch`, `QuickBar`, `AddDevice`, etc.) is open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RightPanelVisibilityState {
    pub panel_visible: bool,
    pub active_tab: RightPanelTab,
    pub active_dialog: Option<CodeDialogKind>,
    pub external_modal_open: bool,
    pub sandbox_fullscreen: bool,
}

impl Default for RightPanelVisibilityState {
    fn default() -> Self {
        Self {
            panel_visible: false,
            active_tab: RightPanelTab::Diff,
            active_dialog: None,
            external_modal_open: false,
            sandbox_fullscreen: false,
        }
    }
}

impl RightPanelVisibilityState {
    #[must_use]
    pub fn should_show_webview(&self) -> bool {
        self.panel_visible
            && self.active_tab == RightPanelTab::SandboxPreview
            && self.active_dialog.is_none()
            && !self.external_modal_open
    }

    pub fn set_panel_visible(&mut self, visible: bool) -> bool {
        self.panel_visible = visible;
        if !visible {
            self.sandbox_fullscreen = false;
        }
        self.should_show_webview()
    }

    pub fn set_active_tab(&mut self, tab: RightPanelTab) -> bool {
        self.active_tab = tab;
        if tab != RightPanelTab::SandboxPreview {
            self.sandbox_fullscreen = false;
        }
        self.should_show_webview()
    }

    pub fn open_dialog(&mut self, dialog: CodeDialogKind) -> bool {
        self.active_dialog = Some(dialog);
        self.should_show_webview()
    }

    pub fn close_dialog(&mut self) -> bool {
        self.active_dialog = None;
        self.should_show_webview()
    }

    pub fn set_external_modal_open(&mut self, open: bool) -> bool {
        self.external_modal_open = open;
        self.should_show_webview()
    }

    pub fn set_sandbox_fullscreen(&mut self, fullscreen: bool) -> bool {
        self.sandbox_fullscreen =
            fullscreen && self.panel_visible && self.active_tab == RightPanelTab::SandboxPreview;
        self.should_show_webview()
    }
}

// ============================================================================
// TaskDiffView ViewModel & Inline Review Comment Compilation
// ============================================================================

/// Diff comparison scope selectable in `TaskDiffView`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum DiffScope {
    #[default]
    BaselineRelative,
    WorkingTree,
    Commit {
        hash: String,
        short_hash: String,
        subject: String,
    },
}

impl DiffScope {
    #[must_use]
    pub fn label(&self) -> String {
        match self {
            Self::BaselineRelative => "基线对比".to_string(),
            Self::WorkingTree => "工作区变更".to_string(),
            Self::Commit {
                short_hash,
                subject,
                ..
            } => {
                if subject.is_empty() {
                    format!("Commit {short_hash}")
                } else {
                    format!("{short_hash} · {}", truncate_chars(subject, 24))
                }
            }
        }
    }
}

/// Split vs Unified diff layout mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DiffViewMode {
    #[default]
    Split,
    Unified,
}

/// Kind of line targeted by an inline review comment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    #[default]
    Add,
    Delete,
    Context,
}

impl DiffLineKind {
    #[must_use]
    pub const fn sign(self) -> char {
        match self {
            Self::Add => '+',
            Self::Delete => '-',
            Self::Context => ' ',
        }
    }

    #[must_use]
    pub fn from_side(side: &str) -> Self {
        if side.eq_ignore_ascii_case("old") || side.eq_ignore_ascii_case("original") {
            Self::Delete
        } else {
            Self::Add
        }
    }
}

/// Interactive inline code-review comment attached to a specific file & line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLineCommentEntry {
    pub id: String,
    pub file_path: String,
    pub line: Option<u32>,
    pub old_line: Option<u32>,
    pub kind: DiffLineKind,
    pub code_snippet: String,
    pub body: String,
    pub created_at: i64,
}

impl DiffLineCommentEntry {
    #[must_use]
    pub fn from_controller_comment(comment: &DiffReviewComment, code_snippet: String) -> Self {
        let is_old = comment.side.eq_ignore_ascii_case("old")
            || comment.side.eq_ignore_ascii_case("original");
        Self {
            id: comment.id.clone(),
            file_path: comment.file_path.clone(),
            line: if is_old { None } else { Some(comment.line) },
            old_line: if is_old { Some(comment.line) } else { None },
            kind: DiffLineKind::from_side(&comment.side),
            code_snippet,
            body: comment.body.clone(),
            created_at: comment.created_at,
        }
    }

    #[must_use]
    pub fn to_controller_comment(&self) -> DiffReviewComment {
        let (line, side) = match (self.line, self.old_line) {
            (Some(n), _) if n > 0 => (n, "new".to_string()),
            (_, Some(o)) if o > 0 => (o, "old".to_string()),
            _ => (1, "new".to_string()),
        };
        DiffReviewComment {
            id: self.id.clone(),
            file_path: self.file_path.clone(),
            line,
            side,
            body: self.body.clone(),
            created_at: self.created_at,
        }
    }

    #[must_use]
    pub fn format_location(&self) -> String {
        if let Some(line) = self.line
            && line > 0
        {
            return format!("{}:{line}", self.file_path);
        }
        if let Some(old_line) = self.old_line
            && old_line > 0
        {
            return format!("{} (旧行 {old_line})", self.file_path);
        }
        self.file_path.clone()
    }

    #[must_use]
    pub fn effective_line(&self) -> u32 {
        self.line
            .filter(|&l| l > 0)
            .or_else(|| self.old_line.filter(|&l| l > 0))
            .unwrap_or(1)
    }

    #[must_use]
    pub fn is_old_side(&self) -> bool {
        self.line.is_none() && self.old_line.is_some()
    }
}

/// Compiles inline diff comments into an agent fix prompt with 100% parity to
/// `src/web/lib/diffComments.ts` (`formatDiffCommentsPrompt`).
#[must_use]
pub fn format_diff_comments_prompt(comments: &[DiffLineCommentEntry]) -> String {
    let valid: Vec<&DiffLineCommentEntry> = comments
        .iter()
        .filter(|c| !c.body.trim().is_empty())
        .collect();
    if valid.is_empty() {
        return String::new();
    }

    let mut lines = vec![
        "请根据以下 Diff 行内审查批注修改代码：".to_string(),
        String::new(),
    ];
    for (index, item) in valid.iter().enumerate() {
        let sign = item.kind.sign();
        let snippet = item.code_snippet.trim();
        lines.push(format!("{}. `{}`", index + 1, item.format_location()));
        if !snippet.is_empty() {
            let clipped: String = snippet
                .chars()
                .take(MAX_DIFF_COMMENT_SNIPPET_CHARS)
                .collect();
            lines.push(format!("   > `{sign}{clipped}`"));
        }
        lines.push(format!("   - 修改意见：{}", item.body.trim()));
    }
    lines.join("\n")
}

/// Convenience compiler directly from [`DiffReviewComment`] records stored in `DesktopAppController`.
#[must_use]
pub fn format_review_comments_prompt(comments: &[DiffReviewComment]) -> String {
    let entries: Vec<DiffLineCommentEntry> = comments
        .iter()
        .map(|c| DiffLineCommentEntry::from_controller_comment(c, String::new()))
        .collect();
    format_diff_comments_prompt(&entries)
}

/// Sibling worktree file overlap reported by `/api/worktrees/overlaps`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeOverlapItem {
    pub task_id: String,
    pub task_title: String,
    pub files: Vec<String>,
}

/// Headless viewmodel for `TaskDiffView`.
#[derive(Debug, Clone, Default)]
pub struct TaskDiffViewModel {
    pub scope: DiffScope,
    pub view_mode: DiffViewMode,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub base_head: Option<String>,
    pub branch_mode: Option<String>,
    pub is_worktree: bool,
    pub behind_commits: u64,
    pub overlaps: Vec<WorktreeOverlapItem>,
    pub files_scope: Option<DiffFilesScope>,
    pub files: Vec<ChangedFile>,
    pub commits: Vec<CommitInfo>,
    pub unified_diff: String,
    pub stats: TaskDiffStats,
    pub diff_truncated: bool,
    pub binary_files: Vec<String>,
    pub file_filter: String,
    pub selected_file: Option<String>,
    pub collapsed_files: HashSet<String>,
    pub comments: Vec<DiffLineCommentEntry>,
    pub editing_comment_id: Option<String>,
    pub loading: bool,
    pub error: Option<String>,
    pub sending_comments: bool,
    next_local_comment_seq: u64,
}

impl TaskDiffViewModel {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Hydrates the diff viewmodel from the JSON payload returned by
    /// `DesktopAppController::get_task_diff(...)` / `get_task_diff_scoped(...)`.
    pub fn apply_diff_response(&mut self, value: &Value) {
        self.loading = false;
        self.error = None;

        self.branch = value
            .get("branch")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.base_branch = value
            .get("baseBranch")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.base_head = value
            .get("baseHead")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.branch_mode = value
            .get("branchMode")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.is_worktree = value
            .get("isWorktree")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.behind_commits = value
            .get("behindCommits")
            .and_then(Value::as_u64)
            .unwrap_or(0);

        if let Some(stats_val) = value.get("diffStats")
            && let Ok(parsed) = serde_json::from_value::<TaskDiffStats>(stats_val.clone())
        {
            self.stats = parsed;
        }

        if let Some(obs_val) = value.get("observation")
            && let Ok(obs) = serde_json::from_value::<GitObservation>(obs_val.clone())
        {
            self.files = obs.files;
            self.files_scope = Some(obs.files_scope);
            self.unified_diff = obs.diff;
            self.diff_truncated = obs.diff_truncated;
            self.binary_files = obs.binary_files;
            self.commits = obs.commits;
            if self.stats.files_changed == 0 && !self.files.is_empty() {
                self.stats.files_changed = self.files.len() as u64;
                self.stats.additions = self.files.iter().filter_map(|f| f.additions).sum();
                self.stats.deletions = self.files.iter().filter_map(|f| f.deletions).sum();
            }
        } else {
            self.unified_diff = value
                .get("diff")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
        }

        // Preserve selected file if it still exists, otherwise pick the first changed file.
        if let Some(selected) = &self.selected_file {
            if !self.files.iter().any(|f| &f.path == selected) {
                self.selected_file = self.files.first().map(|f| f.path.clone());
            }
        } else {
            self.selected_file = self.files.first().map(|f| f.path.clone());
        }
    }

    /// Hydrates sibling worktree file overlaps for Conflict Radar warnings.
    pub fn apply_overlaps_response(&mut self, value: &Value, current_task_id: Option<&str>) {
        let parsed: Vec<WorktreeOverlapItem> = value
            .get("overlaps")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| serde_json::from_value::<WorktreeOverlapItem>(v.clone()).ok())
                    .collect()
            })
            .unwrap_or_default();

        let Some(tid) = current_task_id.filter(|s| !s.trim().is_empty()) else {
            self.overlaps = parsed;
            return;
        };

        let Some(my_files) = parsed
            .iter()
            .find(|item| item.task_id == tid)
            .map(|mine| mine.files.iter().cloned().collect::<HashSet<String>>())
        else {
            self.overlaps.clear();
            return;
        };
        self.overlaps = parsed
            .into_iter()
            .filter(|item| item.task_id != tid)
            .filter_map(|mut item| {
                item.files.retain(|f| my_files.contains(f));
                (!item.files.is_empty()).then_some(item)
            })
            .collect();
    }

    /// Extracts the source code line matching `(file_path, target_line, is_old_side)` from the
    /// currently loaded unified diff, returning an empty string if unavailable.
    #[must_use]
    pub fn extract_code_snippet(
        &self,
        file_path: &str,
        target_line: u32,
        is_old_side: bool,
    ) -> String {
        if target_line == 0 || self.unified_diff.is_empty() {
            return String::new();
        }
        let target_norm = file_path.trim().trim_start_matches("./");
        let mut in_target_file = false;
        let mut old_ln: u32 = 0;
        let mut new_ln: u32 = 0;
        let mut in_hunk = false;

        for raw_line in self.unified_diff.lines() {
            if let Some(rest) = raw_line.strip_prefix("diff --git ") {
                in_hunk = false;
                let mut parts = rest.split_whitespace();
                let a_path = parts
                    .next()
                    .unwrap_or_default()
                    .strip_prefix("a/")
                    .unwrap_or_default();
                let b_path = parts
                    .next()
                    .unwrap_or_default()
                    .strip_prefix("b/")
                    .unwrap_or_default();
                in_target_file = a_path == target_norm || b_path == target_norm;
                continue;
            }
            if let Some(b_hdr) = raw_line.strip_prefix("+++ ") {
                let p = b_hdr.trim().strip_prefix("b/").unwrap_or(b_hdr.trim());
                if p == target_norm {
                    in_target_file = true;
                }
                continue;
            }
            if let Some(a_hdr) = raw_line.strip_prefix("--- ") {
                let p = a_hdr.trim().strip_prefix("a/").unwrap_or(a_hdr.trim());
                if p == target_norm {
                    in_target_file = true;
                }
                continue;
            }
            if !in_target_file {
                continue;
            }
            if raw_line.starts_with("@@ ") {
                if let Some((o_start, n_start)) = parse_unified_hunk_starts(raw_line) {
                    old_ln = o_start;
                    new_ln = n_start;
                    in_hunk = true;
                } else {
                    in_hunk = false;
                }
                continue;
            }
            if !in_hunk {
                continue;
            }
            if let Some(code) = raw_line.strip_prefix('+') {
                if !is_old_side && new_ln == target_line {
                    return code.trim_end().to_string();
                }
                new_ln = new_ln.saturating_add(1);
            } else if let Some(code) = raw_line.strip_prefix('-') {
                if is_old_side && old_ln == target_line {
                    return code.trim_end().to_string();
                }
                old_ln = old_ln.saturating_add(1);
            } else if let Some(code) = raw_line.strip_prefix(' ') {
                if (is_old_side && old_ln == target_line) || (!is_old_side && new_ln == target_line)
                {
                    return code.trim_end().to_string();
                }
                old_ln = old_ln.saturating_add(1);
                new_ln = new_ln.saturating_add(1);
            }
        }
        String::new()
    }

    /// Returns files matching the current case-insensitive `file_filter`.
    #[must_use]
    pub fn filtered_files(&self) -> Vec<&ChangedFile> {
        let q = self.file_filter.trim().to_ascii_lowercase();
        if q.is_empty() {
            return self.files.iter().collect();
        }
        self.files
            .iter()
            .filter(|f| f.path.to_ascii_lowercase().contains(&q))
            .collect()
    }

    /// Returns the unified diff filtered to the currently selected scope / files if needed.
    #[must_use]
    pub fn active_patch_text(&self) -> &str {
        &self.unified_diff
    }

    pub fn toggle_view_mode(&mut self) -> DiffViewMode {
        self.view_mode = match self.view_mode {
            DiffViewMode::Split => DiffViewMode::Unified,
            DiffViewMode::Unified => DiffViewMode::Split,
        };
        self.view_mode
    }

    pub fn set_scope(&mut self, scope: DiffScope) {
        self.scope = scope;
    }

    pub fn toggle_file_collapsed(&mut self, path: &str) -> bool {
        if self.collapsed_files.contains(path) {
            self.collapsed_files.remove(path);
            false
        } else {
            self.collapsed_files.insert(path.to_string());
            true
        }
    }

    pub fn collapse_all(&mut self) {
        for f in &self.files {
            self.collapsed_files.insert(f.path.clone());
        }
    }

    pub fn expand_all(&mut self) {
        self.collapsed_files.clear();
    }

    #[must_use]
    pub fn is_file_collapsed(&self, path: &str) -> bool {
        self.collapsed_files.contains(path)
    }

    pub fn sync_comments_from_controller(&mut self, remote: &[DiffReviewComment]) {
        let existing_snippets: std::collections::HashMap<String, String> = self
            .comments
            .iter()
            .map(|c| (c.id.clone(), c.code_snippet.clone()))
            .collect();
        self.comments = remote
            .iter()
            .map(|c| {
                let snippet = existing_snippets.get(&c.id).cloned().unwrap_or_default();
                DiffLineCommentEntry::from_controller_comment(c, snippet)
            })
            .collect();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_comment(
        &mut self,
        id: Option<String>,
        file_path: impl Into<String>,
        line: Option<u32>,
        old_line: Option<u32>,
        kind: DiffLineKind,
        code_snippet: impl Into<String>,
        body: impl Into<String>,
        created_at: i64,
    ) -> Result<DiffLineCommentEntry, String> {
        let clean_body = body.into().trim().to_string();
        if clean_body.is_empty() {
            return Err("批注内容不能为空".to_string());
        }
        let clean_path = file_path.into().trim().to_string();
        if clean_path.is_empty() {
            return Err("文件路径不能为空".to_string());
        }
        let resolved_id = id.unwrap_or_else(|| {
            self.next_local_comment_seq += 1;
            format!("dc-local-{}", self.next_local_comment_seq)
        });
        let entry = DiffLineCommentEntry {
            id: resolved_id,
            file_path: clean_path,
            line,
            old_line,
            kind,
            code_snippet: code_snippet.into(),
            body: clean_body,
            created_at,
        };
        self.comments.push(entry.clone());
        Ok(entry)
    }

    pub fn edit_comment(&mut self, comment_id: &str, new_body: &str) -> Result<(), String> {
        let clean = new_body.trim();
        if clean.is_empty() {
            return Err("批注内容不能为空".to_string());
        }
        let Some(existing) = self.comments.iter_mut().find(|c| c.id == comment_id) else {
            return Err(format!("未找到批注: {comment_id}"));
        };
        existing.body = clean.to_string();
        if self.editing_comment_id.as_deref() == Some(comment_id) {
            self.editing_comment_id = None;
        }
        Ok(())
    }

    pub fn delete_comment(&mut self, comment_id: &str) -> bool {
        let before = self.comments.len();
        self.comments.retain(|c| c.id != comment_id);
        if self.editing_comment_id.as_deref() == Some(comment_id) {
            self.editing_comment_id = None;
        }
        self.comments.len() != before
    }

    pub fn clear_comments(&mut self) {
        self.comments.clear();
        self.editing_comment_id = None;
    }

    #[must_use]
    pub fn compile_comments_prompt(&self) -> Option<String> {
        let prompt = format_diff_comments_prompt(&self.comments);
        if prompt.is_empty() {
            None
        } else {
            Some(prompt)
        }
    }

    #[must_use]
    pub fn comments_for_file(&self, path: &str) -> Vec<&DiffLineCommentEntry> {
        self.comments
            .iter()
            .filter(|c| c.file_path == path)
            .collect()
    }
}

// ============================================================================
// ChecksTab ViewModel
// ============================================================================

/// Visual badge state for a project check entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckBadgeStatus {
    Idle,
    Running,
    Passed,
    Failed,
    TimedOut,
    Skipped,
    Cancelled,
}

impl CheckBadgeStatus {
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Idle => "未运行",
            Self::Running => "运行中",
            Self::Passed => "通过",
            Self::Failed => "失败",
            Self::TimedOut => "超时",
            Self::Skipped => "已跳过",
            Self::Cancelled => "已取消",
        }
    }
}

/// Configured check command definition from project config.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfiguredCheckCommand {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub match_paths: Vec<String>,
}

/// Display row combining configured check info with latest run result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckItemRow {
    pub id: String,
    pub check_id: String,
    pub name: String,
    pub command: String,
    pub status: CheckBadgeStatus,
    pub duration_ms: Option<u64>,
    pub exit_code: Option<i32>,
    pub reused_from_run: bool,
    pub skip_reason: Option<String>,
    pub bounded_log: String,
    pub log_truncated: bool,
    pub raw_result: Option<TaskCheckResult>,
}

/// Truncates stdout/stderr check logs cleanly from the tail so recent errors remain visible.
#[must_use]
pub fn bound_check_log(raw: &str, max_chars: usize) -> (String, bool) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ("(无输出)".to_string(), false);
    }
    let total = trimmed.chars().count();
    if total <= max_chars {
        return (trimmed.to_string(), false);
    }
    let tail: String = trimmed
        .chars()
        .skip(total.saturating_sub(max_chars))
        .collect();
    (
        format!("…（已截断前 {} 字符）\n{tail}", total - max_chars),
        true,
    )
}

/// Headless viewmodel for `ChecksTab`.
#[derive(Debug, Clone, Default)]
pub struct ChecksTabViewModel {
    pub configured_checks: Vec<ConfiguredCheckCommand>,
    pub latest_snapshot: Option<TaskChecksSnapshot>,
    pub checks_stale: bool,
    pub checks_base_drifted: bool,
    pub running_check_name: Option<String>,
    pub is_running: bool,
    pub is_task_closed: bool,
    pub expanded_check_id: Option<String>,
    pub log_overrides: std::collections::HashMap<String, String>,
    pub busy_action: Option<String>,
    pub error: Option<String>,
}

impl ChecksTabViewModel {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn apply_task_detail(&mut self, detail_json: &Value) {
        let detail = detail_json.get("detail").unwrap_or(detail_json);
        let state = detail.get("state").unwrap_or(detail);

        self.checks_stale = detail
            .get("checksStale")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.checks_base_drifted = detail
            .get("checksBaseDrifted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.is_task_closed = state
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|s| s == "closed");

        self.latest_snapshot = state
            .get("latestChecks")
            .and_then(|v| serde_json::from_value::<TaskChecksSnapshot>(v.clone()).ok());
    }

    pub fn apply_project_config(&mut self, project_json: &Value) {
        let project = project_json.get("project").unwrap_or(project_json);
        let cmds = project
            .get("checks")
            .and_then(|c| c.get("commands"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| {
                        serde_json::from_value::<ConfiguredCheckCommand>(v.clone()).ok()
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        self.configured_checks = cmds;
    }

    pub fn apply_run_checks_response(&mut self, resp: &Value) {
        if let Some(snap_val) = resp.get("snapshot")
            && let Ok(snap) = serde_json::from_value::<TaskChecksSnapshot>(snap_val.clone())
        {
            self.latest_snapshot = Some(snap);
            self.checks_stale = false;
            self.checks_base_drifted = false;
        }
        self.is_running = false;
        self.running_check_name = None;
        self.busy_action = None;
        self.error = None;
    }

    pub fn toggle_expanded(&mut self, item_id: &str) {
        if self.expanded_check_id.as_deref() == Some(item_id) {
            self.expanded_check_id = None;
        } else {
            self.expanded_check_id = Some(item_id.to_string());
        }
    }

    #[must_use]
    pub fn rows(&self) -> Vec<CheckItemRow> {
        let mut rows = Vec::new();
        let mut seen_check_ids = HashSet::new();

        if let Some(snap) = &self.latest_snapshot {
            for r in &snap.results {
                seen_check_ids.insert(r.check_id.clone());
                let is_currently_running = self.is_running
                    && self
                        .running_check_name
                        .as_deref()
                        .is_some_and(|n| n == r.name);
                let status = if is_currently_running {
                    CheckBadgeStatus::Running
                } else if r.skipped == Some(true) || r.outcome == Some(CheckOutcome::Skipped) {
                    CheckBadgeStatus::Skipped
                } else if r.cancelled == Some(true) || r.outcome == Some(CheckOutcome::Cancelled) {
                    CheckBadgeStatus::Cancelled
                } else if r.timed_out || r.outcome == Some(CheckOutcome::TimedOut) {
                    CheckBadgeStatus::TimedOut
                } else if r.passed {
                    CheckBadgeStatus::Passed
                } else {
                    CheckBadgeStatus::Failed
                };
                let raw_log = self
                    .log_overrides
                    .get(&r.id)
                    .map(String::as_str)
                    .unwrap_or(&r.output_preview);
                let (bounded_log, log_truncated) =
                    bound_check_log(raw_log, MAX_CHECK_LOG_VIEW_CHARS);
                rows.push(CheckItemRow {
                    id: r.id.clone(),
                    check_id: r.check_id.clone(),
                    name: r.name.clone(),
                    command: r.command.clone(),
                    status,
                    duration_ms: Some(r.duration_ms),
                    exit_code: r.exit_code,
                    reused_from_run: r.reused_from_run == Some(true) && r.passed,
                    skip_reason: r.skip_reason.clone(),
                    bounded_log,
                    log_truncated,
                    raw_result: Some(r.clone()),
                });
            }
        }

        // Include configured checks that haven't produced a result yet.
        for cfg in &self.configured_checks {
            if seen_check_ids.contains(&cfg.id) {
                continue;
            }
            let status = if self.is_running
                && self
                    .running_check_name
                    .as_deref()
                    .is_some_and(|n| n == cfg.name)
            {
                CheckBadgeStatus::Running
            } else {
                CheckBadgeStatus::Idle
            };
            rows.push(CheckItemRow {
                id: format!("cfg-{}", cfg.id),
                check_id: cfg.id.clone(),
                name: cfg.name.clone(),
                command: cfg.command.clone(),
                status,
                duration_ms: None,
                exit_code: None,
                reused_from_run: false,
                skip_reason: None,
                bounded_log: "(尚未运行)".to_string(),
                log_truncated: false,
                raw_result: None,
            });
        }

        rows
    }

    #[must_use]
    pub fn failed_results(&self) -> Vec<TaskCheckResult> {
        self.latest_snapshot
            .as_ref()
            .map(|snap| {
                snap.results
                    .iter()
                    .filter(|r| is_failed_check_result(r))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Compiles a check-fix prompt using `mgs_core::prompts::format_check_fix_prompt`.
    #[must_use]
    pub fn build_check_fix_prompt(&self, subset_result_ids: Option<&[&str]>) -> Option<String> {
        let mut failed = self.failed_results();
        if let Some(ids) = subset_result_ids {
            failed.retain(|r| ids.contains(&r.id.as_str()) || ids.contains(&r.check_id.as_str()));
        }
        let prompt = format_check_fix_prompt(&failed);
        if prompt.is_empty() {
            None
        } else {
            Some(prompt)
        }
    }

    #[must_use]
    pub fn summary_counts(&self) -> (usize, usize, usize) {
        let rows = self.rows();
        let passed = rows
            .iter()
            .filter(|r| r.status == CheckBadgeStatus::Passed)
            .count();
        let failed = rows
            .iter()
            .filter(|r| {
                matches!(
                    r.status,
                    CheckBadgeStatus::Failed | CheckBadgeStatus::TimedOut
                )
            })
            .count();
        (passed, failed, rows.len())
    }
}

// ============================================================================
// ContextTab ViewModel (Plan, Handoff, Review Report/Findings, Files, Tokens/Cost)
// ============================================================================

/// Section metric in the injected prompt context breakdown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextSectionItem {
    pub key: String,
    pub label: String,
    #[serde(default)]
    pub priority: i32,
    #[serde(default)]
    pub raw_bytes: u64,
    #[serde(default)]
    pub final_bytes: u64,
    #[serde(default)]
    pub est_tokens: u64,
    #[serde(default)]
    pub truncated: bool,
}

/// Aggregated token & estimated cost breakdown across task runs.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TokenCostBreakdown {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    pub estimated_cost_usd: f64,
    pub prompt_est_tokens: u64,
    pub prompt_bytes: u64,
    pub context_window: Option<u64>,
    pub peak_context_tokens: Option<u64>,
}

impl TokenCostBreakdown {
    #[must_use]
    pub fn context_percent(&self) -> Option<u8> {
        let window = self.context_window.filter(|&w| w > 0)?;
        let peak = self.peak_context_tokens.unwrap_or(self.prompt_est_tokens);
        let pct = ((peak as f64 / window as f64) * 100.0).round() as u64;
        Some(pct.min(100) as u8)
    }
}

/// Compact token formatting (`12.4k`, `1.2M`, etc.).
#[must_use]
pub fn format_compact_tokens(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        format!("{:.1}M", tokens as f64 / 1_000_000.0)
    } else if tokens >= 1_000 {
        format!("{:.1}k", tokens as f64 / 1_000.0)
    } else {
        tokens.to_string()
    }
}

/// Compact summary of a single persisted run displayed in the Audit / Runs card.
#[derive(Debug, Clone, PartialEq)]
pub struct RunHistoryItem {
    pub id: String,
    pub kind: String,
    pub harness: String,
    pub model: String,
    pub status: String,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub duration_ms: Option<u64>,
    pub total_tokens: u64,
    pub estimated_cost_usd: f64,
    pub error: Option<String>,
}

/// Headless viewmodel for `ContextTab`.
#[derive(Debug, Clone, Default)]
pub struct ContextTabViewModel {
    pub plan_markdown: Option<String>,
    pub handoff_markdown: Option<String>,
    pub handoff_mode: Option<String>,
    pub handoff_reason: Option<String>,
    pub target_label: Option<String>,
    pub sections: Vec<ContextSectionItem>,
    pub review_report: Option<ReviewReport>,
    pub review_stale: bool,
    pub selected_finding_ids: HashSet<String>,
    pub touched_files: Vec<ChangedFile>,
    pub runs: Vec<RunHistoryItem>,
    pub token_cost: TokenCostBreakdown,
    pub loading: bool,
    pub error: Option<String>,
}

impl ContextTabViewModel {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn apply_task_detail(&mut self, detail_json: &Value) {
        let detail = detail_json.get("detail").unwrap_or(detail_json);
        let state = detail.get("state").unwrap_or(detail);

        self.plan_markdown = detail
            .get("planMarkdown")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .filter(|s| !s.trim().is_empty());

        self.review_stale = detail
            .get("reviewStale")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if let Some(rev_val) = state.get("latestReview")
            && let Ok(report) = serde_json::from_value::<ReviewReport>(rev_val.clone())
        {
            self.set_review_report(Some(report));
        } else {
            self.set_review_report(None);
        }

        // Aggregate token & cost breakdown and structured run history across task runs.
        let mut tc = TokenCostBreakdown {
            prompt_est_tokens: self.token_cost.prompt_est_tokens,
            prompt_bytes: self.token_cost.prompt_bytes,
            ..TokenCostBreakdown::default()
        };
        let mut run_items = Vec::new();
        if let Some(runs) = state.get("runs").and_then(Value::as_array) {
            for run in runs {
                let mut run_tokens = 0u64;
                let mut run_cost = 0.0f64;
                if let Some(usage) = run.get("usage") {
                    let inp = usage
                        .get("inputTokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let out = usage
                        .get("outputTokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let cached = usage
                        .get("cachedInputTokens")
                        .or_else(|| usage.get("cacheReadInputTokens"))
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let total = usage
                        .get("totalTokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(inp + out);
                    let cost = usage
                        .get("costUsd")
                        .or_else(|| usage.get("estimatedCostUsd"))
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    run_tokens = total;
                    run_cost = cost;
                    tc.input_tokens += inp;
                    tc.output_tokens += out;
                    tc.cached_tokens += cached;
                    tc.total_tokens += total;
                    tc.estimated_cost_usd += cost;
                    if let Some(cw) = usage.get("contextWindow").and_then(Value::as_u64) {
                        tc.context_window = Some(cw);
                    }
                    let peak = inp.saturating_add(cached);
                    if peak > 0 {
                        tc.peak_context_tokens =
                            Some(tc.peak_context_tokens.unwrap_or(0).max(peak));
                    }
                }
                let started_at = run.get("startedAt").and_then(Value::as_i64);
                let finished_at = run.get("finishedAt").and_then(Value::as_i64);
                let duration_ms = match (started_at, finished_at) {
                    (Some(s), Some(f)) if f >= s => Some((f - s) as u64),
                    _ => None,
                };
                run_items.push(RunHistoryItem {
                    id: run
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    kind: run
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or("turn")
                        .to_string(),
                    harness: run
                        .get("harness")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    model: run
                        .get("effectiveModel")
                        .or_else(|| run.get("model"))
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    status: run
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_string(),
                    started_at,
                    finished_at,
                    duration_ms,
                    total_tokens: run_tokens,
                    estimated_cost_usd: run_cost,
                    error: run
                        .get("errorSummary")
                        .or_else(|| run.get("error"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string),
                });
            }
        }
        run_items.reverse();
        self.runs = run_items;
        self.token_cost = tc;
    }

    pub fn apply_context_preview(&mut self, preview_json: &Value) {
        let preview = preview_json.get("preview").unwrap_or(preview_json);
        self.loading = false;
        self.error = None;

        self.handoff_mode = preview
            .get("handoffMode")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.handoff_reason = preview
            .get("handoffReason")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.handoff_markdown = preview
            .get("handoffMarkdown")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .filter(|s| !s.trim().is_empty());

        if let Some(target) = preview.get("selectedTarget") {
            let h = target
                .get("harness")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let m = target
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !h.is_empty() || !m.is_empty() {
                self.target_label = Some(format!("{h}/{m}"));
            }
        }

        self.token_cost.prompt_bytes = preview
            .get("promptBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        self.token_cost.prompt_est_tokens = preview
            .get("promptEstTokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);

        self.sections = preview
            .get("sections")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| serde_json::from_value::<ContextSectionItem>(v.clone()).ok())
                    .collect()
            })
            .unwrap_or_default();
    }

    pub fn set_touched_files(&mut self, files: Vec<ChangedFile>) {
        self.touched_files = files;
    }

    pub fn set_review_report(&mut self, report: Option<ReviewReport>) {
        self.selected_finding_ids.clear();
        if let Some(ref r) = report
            && let Some(findings) = &r.findings
        {
            for f in findings {
                if f.disposition != Some(ReviewFindingDisposition::Waived)
                    && f.severity == ReviewFindingSeverity::High
                {
                    self.selected_finding_ids.insert(f.id.clone());
                }
            }
        }
        self.review_report = report;
    }

    #[must_use]
    pub fn effective_review_verdict(&self) -> Option<ReviewVerdict> {
        resolve_effective_review_verdict(self.review_report.as_ref())
    }

    /// Toggles a finding between `Open` (accepted for tracking/fixing) and `Waived`.
    pub fn toggle_finding_disposition(
        &mut self,
        finding_id: &str,
    ) -> Option<ReviewFindingDisposition> {
        let report = self.review_report.as_mut()?;
        let findings = report.findings.as_mut()?;
        let finding = findings.iter_mut().find(|f| f.id == finding_id)?;
        let next = if finding.disposition == Some(ReviewFindingDisposition::Waived) {
            ReviewFindingDisposition::Open
        } else {
            ReviewFindingDisposition::Waived
        };
        finding.disposition = Some(next);
        if next == ReviewFindingDisposition::Waived {
            self.selected_finding_ids.remove(finding_id);
        }
        Some(next)
    }

    pub fn toggle_finding_selected(&mut self, finding_id: &str) {
        let is_waived = self
            .review_report
            .as_ref()
            .and_then(|r| r.findings.as_ref())
            .and_then(|fs| fs.iter().find(|f| f.id == finding_id))
            .is_some_and(|f| f.disposition == Some(ReviewFindingDisposition::Waived));
        if is_waived {
            self.selected_finding_ids.remove(finding_id);
            return;
        }
        if self.selected_finding_ids.contains(finding_id) {
            self.selected_finding_ids.remove(finding_id);
        } else {
            self.selected_finding_ids.insert(finding_id.to_string());
        }
    }

    pub fn select_all_open_findings(&mut self) {
        self.selected_finding_ids.clear();
        if let Some(findings) = self
            .review_report
            .as_ref()
            .and_then(|r| r.findings.as_ref())
        {
            for f in findings {
                if f.disposition != Some(ReviewFindingDisposition::Waived) {
                    self.selected_finding_ids.insert(f.id.clone());
                }
            }
        }
    }

    /// Compiles a review-fix prompt using `mgs_core::prompts::format_review_fix_prompt`.
    #[must_use]
    pub fn build_review_fix_prompt(&self, subset_ids: Option<&[&str]>) -> Option<String> {
        let findings = self
            .review_report
            .as_ref()
            .and_then(|r| r.findings.as_ref())?;
        let chosen: Vec<ReviewFinding> = findings
            .iter()
            .filter(|f| f.disposition != Some(ReviewFindingDisposition::Waived))
            .filter(|f| match subset_ids {
                Some(ids) => ids.contains(&f.id.as_str()),
                None => self.selected_finding_ids.contains(&f.id),
            })
            .cloned()
            .collect();
        let prompt = format_review_fix_prompt(&chosen);
        if prompt.is_empty() {
            None
        } else {
            Some(prompt)
        }
    }
}

// ============================================================================
// Action Modal ViewModels: Delivery, Rewind, Handoff, Promote
// ============================================================================

/// Delivery merge strategy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DeliveryMergeStrategy {
    #[default]
    Squash,
    Merge,
}

impl DeliveryMergeStrategy {
    #[must_use]
    pub const fn as_wire_str(self) -> &'static str {
        match self {
            Self::Squash => "squash",
            Self::Merge => "merge",
        }
    }
}

/// Form state & validation for `TaskDeliveryDialog`.
#[derive(Debug, Clone)]
pub struct DeliveryDialogForm {
    pub mode: DeliveryActionMode,
    pub strategy: DeliveryMergeStrategy,
    pub subject: String,
    pub body: String,
    pub pr_body: String,
    pub pr_base_branch: String,
    pub available_branches: Vec<String>,
    pub source_branch: Option<String>,
    pub target_branch: Option<String>,
    pub branch_mode: String,
    pub has_origin_remote: bool,
    pub push_after_merge: bool,
    pub release_after_pr: bool,
    pub release_after_commit: bool,
    pub target_worktree_dirty: bool,
    pub target_worktree_dirty_files: u64,
    pub behind_commits: u64,
    pub is_pr_update: bool,
    pub pr_number: Option<u64>,
    pub pr_url: Option<String>,
    pub suggest_source: Option<DeliverySuggestSource>,
    pub suggesting: bool,
    pub suggest_done: bool,
    pub submitting: bool,
    pub submit_error: Option<String>,
    pub success_notice: Option<String>,
    pub cascade_results: Vec<CascadeSyncItemResult>,
}

impl Default for DeliveryDialogForm {
    fn default() -> Self {
        Self {
            mode: DeliveryActionMode::Merge,
            strategy: DeliveryMergeStrategy::Squash,
            subject: String::new(),
            body: String::new(),
            pr_body: String::new(),
            pr_base_branch: "main".to_string(),
            available_branches: Vec::new(),
            source_branch: None,
            target_branch: Some("main".to_string()),
            branch_mode: "spawn".to_string(),
            has_origin_remote: false,
            push_after_merge: false,
            release_after_pr: true,
            release_after_commit: true,
            target_worktree_dirty: false,
            target_worktree_dirty_files: 0,
            behind_commits: 0,
            is_pr_update: false,
            pr_number: None,
            pr_url: None,
            suggest_source: None,
            suggesting: false,
            suggest_done: false,
            submitting: false,
            submit_error: None,
            success_notice: None,
            cascade_results: Vec::new(),
        }
    }
}

impl DeliveryDialogForm {
    #[must_use]
    pub fn new(mode: DeliveryActionMode) -> Self {
        Self {
            mode,
            ..Self::default()
        }
    }

    pub fn apply_task_context(&mut self, detail_json: &Value, diff_json: Option<&Value>) {
        let detail = detail_json.get("detail").unwrap_or(detail_json);
        let state = detail.get("state").unwrap_or(detail);

        if self.subject.trim().is_empty()
            && let Some(title) = state.get("title").and_then(Value::as_str)
        {
            self.subject = title.to_string();
        }
        if let Some(wt) = state.get("worktree") {
            self.source_branch = wt
                .get("branch")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            if let Some(base) = wt.get("baseBranch").and_then(Value::as_str) {
                self.target_branch = Some(base.to_string());
                if self.pr_base_branch.trim().is_empty() || self.pr_base_branch == "main" {
                    self.pr_base_branch = base.to_string();
                }
            }
            if let Some(bm) = wt.get("branchMode").and_then(Value::as_str) {
                self.branch_mode = bm.to_string();
            }
        }
        if let Some(pr) = state.get("delivery").and_then(|d| d.get("pr")) {
            self.pr_number = pr.get("number").and_then(Value::as_u64);
            self.pr_url = pr
                .get("url")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            self.is_pr_update = pr.get("state").and_then(Value::as_str) == Some("open");
            if let Some(base) = pr.get("baseBranch").and_then(Value::as_str) {
                self.pr_base_branch = base.to_string();
            }
        }
        if let Some(diff) = diff_json {
            if let Some(base) = diff.get("baseBranch").and_then(Value::as_str) {
                self.target_branch = Some(base.to_string());
            }
            if let Some(behind) = diff.get("behindCommits").and_then(Value::as_u64) {
                self.behind_commits = behind;
            }
            if let Some(has_remote) = diff.get("hasOriginRemote").and_then(Value::as_bool) {
                self.has_origin_remote = has_remote;
            }
            if let Some(dirty) = diff.get("targetWorktreeDirty").and_then(Value::as_bool) {
                self.target_worktree_dirty = dirty;
            }
            if let Some(cnt) = diff
                .get("targetWorktreeDirtyFilesCount")
                .and_then(Value::as_u64)
            {
                self.target_worktree_dirty_files = cnt;
            }
        }
    }

    pub fn apply_suggestion(&mut self, resp: &Value) {
        let obj = resp.get("suggestion").unwrap_or(resp);
        if let Some(subject) = obj.get("subject").and_then(Value::as_str)
            && !subject.trim().is_empty()
        {
            self.subject = subject.trim().to_string();
        }
        if let Some(body) = obj.get("body").and_then(Value::as_str) {
            self.body = body.trim().to_string();
        }
        if let Some(pr_body) = obj.get("prBody").and_then(Value::as_str) {
            self.pr_body = pr_body.trim().to_string();
        }
        self.suggest_source = obj
            .get("source")
            .and_then(|v| serde_json::from_value::<DeliverySuggestSource>(v.clone()).ok());
        self.suggesting = false;
        self.suggest_done = true;
    }

    pub fn apply_delivery_response(&mut self, resp: &Value) {
        self.submitting = false;
        self.submit_error = None;
        let cascade = resp
            .get("cascadeSync")
            .or_else(|| resp.get("cascadeResults"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| serde_json::from_value::<CascadeSyncItemResult>(v.clone()).ok())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        self.cascade_results = cascade;
        if let Some(pr) = resp.get("pr") {
            self.pr_number = pr.get("number").and_then(Value::as_u64);
            self.pr_url = pr
                .get("url")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            self.is_pr_update = pr.get("state").and_then(Value::as_str) == Some("open");
        }
        self.success_notice = Some(match self.mode {
            DeliveryActionMode::Merge => "已完成合入".to_string(),
            DeliveryActionMode::Commit => "已完成分支整理提交".to_string(),
            DeliveryActionMode::Pr => {
                if let Some(num) = self.pr_number {
                    format!("PR #{num} 已同步")
                } else {
                    "PR 已创建/更新".to_string()
                }
            }
            DeliveryActionMode::Push => "已推送到远端".to_string(),
            DeliveryActionMode::SyncPr => "已同步远端 PR 状态".to_string(),
        });
    }

    #[must_use]
    pub fn build_commit_message(&self) -> String {
        let subj = self.subject.trim();
        let body = self.body.trim();
        if body.is_empty() {
            subj.to_string()
        } else {
            format!("{subj}\n\n{body}")
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        match self.mode {
            DeliveryActionMode::Merge => {
                if self.target_worktree_dirty {
                    let target = self.target_branch.as_deref().unwrap_or("主干");
                    return Err(format!(
                        "目标分支 {target} 所在工作区存在未提交改动，暂无法直接合入"
                    ));
                }
                if self.subject.trim().is_empty() {
                    return Err("请输入合入提交标题".to_string());
                }
            }
            DeliveryActionMode::Commit => {
                if self.subject.trim().is_empty() {
                    return Err("请输入分支提交标题".to_string());
                }
            }
            DeliveryActionMode::Pr => {
                if self.subject.trim().is_empty() {
                    return Err("请输入 PR 标题".to_string());
                }
                let effective_base = if !self.pr_base_branch.trim().is_empty() {
                    self.pr_base_branch.trim()
                } else {
                    self.target_branch.as_deref().unwrap_or("")
                };
                if effective_base.is_empty() {
                    return Err("请选择 PR 目标分支".to_string());
                }
            }
            DeliveryActionMode::Push => {
                if !self.has_origin_remote {
                    return Err("当前仓库未配置 origin 远端，无法推送".to_string());
                }
            }
            DeliveryActionMode::SyncPr => {
                if self.pr_number.is_none() && !self.is_pr_update {
                    return Err("当前任务尚未关联 PR".to_string());
                }
            }
        }
        Ok(())
    }

    #[must_use]
    pub fn build_payload(&self) -> Value {
        let commit_message = self.build_commit_message();
        match self.mode {
            DeliveryActionMode::Merge => json!({
                "strategy": self.strategy.as_wire_str(),
                "commitMessage": commit_message,
                "push": self.has_origin_remote && self.push_after_merge,
            }),
            DeliveryActionMode::Commit => json!({
                "commitMessage": commit_message,
                "push": self.has_origin_remote && self.push_after_merge,
                "releaseLocalWorktree": self.release_after_commit,
            }),
            DeliveryActionMode::Pr => json!({
                "prTitle": self.subject.trim(),
                "prBody": if self.pr_body.trim().is_empty() { self.body.trim() } else { self.pr_body.trim() },
                "commitMessage": commit_message,
                "baseBranch": if self.pr_base_branch.trim().is_empty() {
                    self.target_branch.as_deref().unwrap_or("main")
                } else {
                    self.pr_base_branch.trim()
                },
                "releaseLocalWorktree": self.release_after_pr,
            }),
            DeliveryActionMode::Push | DeliveryActionMode::SyncPr => json!({}),
        }
    }
}

/// Selectable rewind checkpoint derived from a user message in the task conversation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewindCheckpointOption {
    pub message_id: String,
    pub snippet: String,
    pub at: i64,
    pub has_git_checkpoint: bool,
}

/// Form state & validation for `TaskRewindDialog`.
#[derive(Debug, Clone)]
pub struct RewindDialogForm {
    pub message_id: String,
    pub message_snippet: String,
    pub checkpoints: Vec<RewindCheckpointOption>,
    pub mode: TaskRewindMode,
    pub preview: Option<TaskRewindPreview>,
    pub has_unsent_draft: bool,
    pub replace_draft: bool,
    pub is_task_busy: bool,
    pub last_backup_id: Option<String>,
    pub loading: bool,
    pub submitting: bool,
    pub undoing: bool,
    pub error: Option<String>,
    pub success_notice: Option<String>,
}

impl Default for RewindDialogForm {
    fn default() -> Self {
        Self {
            message_id: String::new(),
            message_snippet: String::new(),
            checkpoints: Vec::new(),
            mode: TaskRewindMode::ConversationAndCode,
            preview: None,
            has_unsent_draft: false,
            replace_draft: false,
            is_task_busy: false,
            last_backup_id: None,
            loading: false,
            submitting: false,
            undoing: false,
            error: None,
            success_notice: None,
        }
    }
}

impl RewindDialogForm {
    #[must_use]
    pub fn for_message(message_id: impl Into<String>, snippet: impl Into<String>) -> Self {
        Self {
            message_id: message_id.into(),
            message_snippet: snippet.into(),
            ..Self::default()
        }
    }

    /// Populates rewindable user-message checkpoints (newest first) from a `get_task_detail`
    /// JSON response. If no `message_id` is currently selected, defaults to the latest rewindable
    /// user message.
    pub fn apply_task_messages_json(&mut self, detail_json: &Value) {
        let detail = detail_json.get("detail").unwrap_or(detail_json);
        let state = detail.get("state").unwrap_or(detail);

        if let Some(running) = detail.get("isRunning").and_then(Value::as_bool) {
            self.is_task_busy = running;
        }

        let mut opts: Vec<RewindCheckpointOption> = state
            .get("messages")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|m| m.get("role").and_then(Value::as_str) == Some("user"))
                    .filter_map(|m| {
                        let id = m.get("id").and_then(Value::as_str)?.trim();
                        if id.is_empty() {
                            return None;
                        }
                        let raw_text = m.get("text").and_then(Value::as_str).unwrap_or_default();
                        let snippet = if raw_text.trim().is_empty() {
                            format!("消息 {id}")
                        } else {
                            truncate_chars(raw_text, 120)
                        };
                        let at = m.get("at").and_then(Value::as_i64).unwrap_or(0);
                        let has_git_checkpoint = m
                            .get("checkpoint")
                            .and_then(|cp| cp.get("gitCommit"))
                            .and_then(Value::as_str)
                            .is_some_and(|h| !h.trim().is_empty());
                        Some(RewindCheckpointOption {
                            message_id: id.to_string(),
                            snippet,
                            at,
                            has_git_checkpoint,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        // Present newest user messages first for quick rewind targeting.
        opts.reverse();
        self.checkpoints = opts;

        if self.message_id.trim().is_empty() {
            if let Some(latest) = self.checkpoints.first() {
                self.message_id = latest.message_id.clone();
                self.message_snippet = latest.snippet.clone();
            }
        } else if self.message_snippet.is_empty()
            && let Some(matched) = self
                .checkpoints
                .iter()
                .find(|c| c.message_id == self.message_id)
        {
            self.message_snippet = matched.snippet.clone();
        }
    }

    /// Selects a checkpoint from `self.checkpoints`, clearing stale preview state.
    pub fn select_checkpoint(&mut self, message_id: &str) -> bool {
        let Some(opt) = self
            .checkpoints
            .iter()
            .find(|c| c.message_id == message_id)
            .cloned()
        else {
            return false;
        };
        if self.message_id == opt.message_id {
            return false;
        }
        self.message_id = opt.message_id;
        self.message_snippet = opt.snippet;
        self.preview = None;
        self.error = None;
        true
    }

    #[must_use]
    pub fn has_target_message(&self) -> bool {
        !self.message_id.trim().is_empty()
    }

    pub fn apply_preview(&mut self, preview: TaskRewindPreview) {
        self.loading = false;
        self.error = None;
        if self.message_snippet.is_empty() {
            self.message_snippet = truncate_chars(&preview.message_text, 140);
        }
        let can_revert = (preview.can_restore_code && preview.code_changes_detected)
            || preview.plan_changes_detected;
        self.mode = if can_revert {
            TaskRewindMode::ConversationAndCode
        } else {
            TaskRewindMode::ConversationOnly
        };
        self.preview = Some(preview);
    }

    pub fn apply_preview_json(&mut self, value: &Value) -> Result<(), String> {
        let obj = value.get("preview").unwrap_or(value);
        let parsed = serde_json::from_value::<TaskRewindPreview>(obj.clone())
            .map_err(|e| format!("解析回退预览失败: {e}"))?;
        self.apply_preview(parsed);
        Ok(())
    }

    #[must_use]
    pub fn can_restore_code_or_plan(&self) -> bool {
        self.preview
            .as_ref()
            .is_some_and(|p| p.can_restore_code || p.plan_changes_detected)
    }

    #[must_use]
    pub fn can_undo(&self) -> bool {
        self.last_backup_id
            .as_deref()
            .is_some_and(|id| !id.trim().is_empty())
            && !self.is_task_busy
            && !self.submitting
            && !self.undoing
    }

    pub fn validate_execute(&self) -> Result<RewindExecuteRequest, String> {
        if self.is_task_busy {
            return Err("当前任务正在运行，请先停止运行后再回退".to_string());
        }
        if self.message_id.trim().is_empty() {
            return Err("请选择要回退的目标消息节点".to_string());
        }
        if self.mode == TaskRewindMode::CodeOnly && !self.can_restore_code_or_plan() {
            return Err("该节点无可恢复的代码或方案快照".to_string());
        }
        let mode_str = match self.mode {
            TaskRewindMode::ConversationAndCode => "conversation_and_code",
            TaskRewindMode::ConversationOnly => "conversation_only",
            TaskRewindMode::CodeOnly => "code_only",
        };
        Ok(RewindExecuteRequest {
            message_id: self.message_id.clone(),
            mode: mode_str.to_string(),
        })
    }

    pub fn record_rewind_result(&mut self, value: &Value) {
        self.submitting = false;
        self.error = None;
        let obj = value.get("result").unwrap_or(value);
        self.last_backup_id = obj
            .get("backupId")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.success_notice = Some("已执行回退（已生成可撤销的持久化备份）".to_string());
    }

    pub fn record_undo_complete(&mut self) {
        self.undoing = false;
        self.error = None;
        self.last_backup_id = None;
        self.success_notice = Some("已撤销上次回退并恢复持久化备份".to_string());
    }
}

/// Code origin strategy when handing off a task to a fresh 0%-context task.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffOriginMode {
    #[default]
    Base,
    CurrentBranch,
    CurrentState,
}

impl HandoffOriginMode {
    #[must_use]
    pub const fn as_wire_str(self) -> &'static str {
        match self {
            Self::Base => "base",
            Self::CurrentBranch => "current_branch",
            Self::CurrentState => "current_state",
        }
    }

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Base => "基于基线分支 (base)",
            Self::CurrentBranch => "基于当前任务分支 (current_branch)",
            Self::CurrentState => "包含未提交改动 (current_state)",
        }
    }
}

/// Form state & validation for `TaskHandoffDialog`.
#[derive(Debug, Clone)]
pub struct HandoffDialogForm {
    pub source_task_id: String,
    pub source_title: String,
    pub title: String,
    pub goal: String,
    pub origin_mode: HandoffOriginMode,
    pub brief_markdown: String,
    pub copy_plan: bool,
    pub run_immediately: bool,
    pub is_git_repo: bool,
    pub has_plan: bool,
    pub can_carry_current_branch: bool,
    pub can_carry_current_state: bool,
    pub base_branch: Option<String>,
    pub source_branch: Option<String>,
    pub diff_stats: TaskDiffStats,
    pub loading: bool,
    pub submitting: bool,
    pub error: Option<String>,
}

impl Default for HandoffDialogForm {
    fn default() -> Self {
        Self {
            source_task_id: String::new(),
            source_title: String::new(),
            title: String::new(),
            goal: String::new(),
            origin_mode: HandoffOriginMode::Base,
            brief_markdown: String::new(),
            copy_plan: false,
            run_immediately: false,
            is_git_repo: false,
            has_plan: false,
            can_carry_current_branch: false,
            can_carry_current_state: false,
            base_branch: None,
            source_branch: None,
            diff_stats: TaskDiffStats::default(),
            loading: false,
            submitting: false,
            error: None,
        }
    }
}

impl HandoffDialogForm {
    pub const DEFAULT_IMMEDIATE_PROMPT: &'static str =
        "请先阅读交接简报与当前工作区状态，然后开始推进后续目标。";

    #[must_use]
    pub fn for_task(task_id: impl Into<String>, source_title: impl Into<String>) -> Self {
        let src = source_title.into();
        Self {
            source_task_id: task_id.into(),
            title: format!("{src}（续）"),
            source_title: src,
            ..Self::default()
        }
    }

    pub fn apply_preview_json(&mut self, value: &Value) {
        let p = value.get("preview").unwrap_or(value);
        self.loading = false;
        self.error = None;
        if let Some(suggested) = p.get("suggestedTitle").and_then(Value::as_str)
            && !suggested.trim().is_empty()
        {
            self.title = suggested.to_string();
        }
        if let Some(brief) = p.get("briefMarkdown").and_then(Value::as_str) {
            self.brief_markdown = brief.to_string();
        }
        self.is_git_repo = p.get("isGitRepo").and_then(Value::as_bool).unwrap_or(false);
        self.has_plan = p.get("hasPlan").and_then(Value::as_bool).unwrap_or(false);
        self.copy_plan = self.has_plan;
        self.can_carry_current_branch = p
            .get("canCarryCurrentBranch")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.can_carry_current_state = p
            .get("canCarryCurrentState")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.base_branch = p
            .get("baseBranch")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.source_branch = p
            .get("sourceBranch")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        if let Some(ds) = p.get("diffStats")
            && let Ok(parsed) = serde_json::from_value::<TaskDiffStats>(ds.clone())
        {
            self.diff_stats = parsed;
        }
        self.sanitize_origin_mode();
    }

    pub fn set_origin_mode(&mut self, mode: HandoffOriginMode) -> Result<(), String> {
        match mode {
            HandoffOriginMode::Base => {
                self.origin_mode = mode;
                Ok(())
            }
            HandoffOriginMode::CurrentBranch => {
                if !self.is_git_repo || !self.can_carry_current_branch {
                    return Err("当前任务无本地独立分支，不可基于任务分支派生".to_string());
                }
                self.origin_mode = mode;
                Ok(())
            }
            HandoffOriginMode::CurrentState => {
                if !self.is_git_repo || !self.can_carry_current_state {
                    return Err("当前工作区干净，无未提交改动可携带".to_string());
                }
                self.origin_mode = mode;
                Ok(())
            }
        }
    }

    pub fn sanitize_origin_mode(&mut self) {
        if !self.is_git_repo {
            self.origin_mode = HandoffOriginMode::Base;
            return;
        }
        if self.origin_mode == HandoffOriginMode::CurrentState && !self.can_carry_current_state {
            self.origin_mode = HandoffOriginMode::Base;
        }
        if self.origin_mode == HandoffOriginMode::CurrentBranch && !self.can_carry_current_branch {
            self.origin_mode = HandoffOriginMode::Base;
        }
    }

    pub fn validate_and_build_payload(&self) -> Result<Value, String> {
        let title = self.title.trim();
        if title.is_empty() {
            return Err("请输入新任务标题".to_string());
        }
        if self.is_git_repo {
            if self.origin_mode == HandoffOriginMode::CurrentBranch
                && !self.can_carry_current_branch
            {
                return Err("当前任务不可基于任务分支派生".to_string());
            }
            if self.origin_mode == HandoffOriginMode::CurrentState && !self.can_carry_current_state
            {
                return Err("当前工作区无未提交改动可携带".to_string());
            }
        }

        let effective_origin = if self.is_git_repo {
            self.origin_mode.as_wire_str()
        } else {
            HandoffOriginMode::Base.as_wire_str()
        };
        let mut obj = serde_json::Map::new();
        obj.insert("title".into(), Value::String(title.to_string()));
        obj.insert(
            "originMode".into(),
            Value::String(effective_origin.to_string()),
        );
        obj.insert(
            "copyPlan".into(),
            Value::Bool(self.has_plan && self.copy_plan),
        );
        if !self.goal.trim().is_empty() {
            obj.insert("goal".into(), Value::String(self.goal.trim().to_string()));
        }
        if !self.brief_markdown.trim().is_empty() {
            obj.insert(
                "briefMarkdown".into(),
                Value::String(self.brief_markdown.trim().to_string()),
            );
        }
        if self.run_immediately {
            let prompt = if self.goal.trim().is_empty() {
                Self::DEFAULT_IMMEDIATE_PROMPT
            } else {
                self.goal.trim()
            };
            obj.insert("initialPrompt".into(), Value::String(prompt.to_string()));
        }
        Ok(Value::Object(obj))
    }
}

/// Candidate target project for promoting a General Workspace task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromoteProjectOption {
    pub id: String,
    pub name: String,
    pub root: String,
    pub is_git_repo: bool,
    pub node_id: Option<String>,
    pub node_name: Option<String>,
    pub online: bool,
}

/// Form state & validation for `TaskPromoteDialog`.
#[derive(Debug, Clone, Default)]
pub struct PromoteDialogForm {
    pub source_task_id: String,
    pub source_title: String,
    pub source_closed: bool,
    pub source_running: bool,
    pub source_has_queued_turns: bool,
    pub projects: Vec<PromoteProjectOption>,
    pub target_project_id: Option<String>,
    pub title: String,
    pub use_worktree: bool,
    pub close_source: bool,
    pub initial_prompt: String,
    pub has_plan: bool,
    pub attachment_count: usize,
    pub has_discussion: bool,
    pub submitting: bool,
    pub error: Option<String>,
}

impl PromoteDialogForm {
    #[must_use]
    pub fn for_task(
        task_id: impl Into<String>,
        source_title: impl Into<String>,
        projects: Vec<PromoteProjectOption>,
    ) -> Self {
        let src = source_title.into();
        let default_proj = projects
            .iter()
            .find(|p| p.online)
            .or_else(|| projects.first());
        let target_project_id = default_proj.map(|p| p.id.clone());
        let use_worktree = default_proj.is_some_and(|p| p.is_git_repo);
        Self {
            source_task_id: task_id.into(),
            title: src.clone(),
            source_title: src,
            projects,
            target_project_id,
            use_worktree,
            close_source: true,
            ..Self::default()
        }
    }

    pub fn select_project(&mut self, project_id: &str) {
        if let Some(proj) = self.projects.iter().find(|p| p.id == project_id) {
            self.target_project_id = Some(proj.id.clone());
            self.use_worktree = proj.is_git_repo;
        }
    }

    #[must_use]
    pub fn selected_project(&self) -> Option<&PromoteProjectOption> {
        let id = self.target_project_id.as_deref()?;
        self.projects.iter().find(|p| p.id == id)
    }

    #[must_use]
    pub fn close_source_blocked_reason(&self) -> Option<&'static str> {
        if self.source_closed {
            Some("closed")
        } else if self.source_running {
            Some("running")
        } else if self.source_has_queued_turns {
            Some("queued_turns")
        } else {
            None
        }
    }

    #[must_use]
    pub fn effective_close_source(&self) -> bool {
        self.close_source && self.close_source_blocked_reason().is_none()
    }

    pub fn validate_and_build_payload(&self) -> Result<Value, String> {
        let Some(proj) = self.selected_project() else {
            return Err("请选择目标项目".to_string());
        };
        if !proj.online {
            return Err(format!("所选项目「{}」所在设备当前离线", proj.name));
        }
        let title = self.title.trim();
        if title.is_empty() {
            return Err("请输入任务标题".to_string());
        }
        let mut obj = serde_json::Map::new();
        obj.insert("targetProjectId".into(), Value::String(proj.id.clone()));
        obj.insert("title".into(), Value::String(title.to_string()));
        obj.insert(
            "useWorktree".into(),
            Value::Bool(proj.is_git_repo && self.use_worktree),
        );
        obj.insert(
            "closeSource".into(),
            Value::Bool(self.effective_close_source()),
        );
        if !self.initial_prompt.trim().is_empty() {
            obj.insert(
                "initialPrompt".into(),
                Value::String(self.initial_prompt.trim().to_string()),
            );
        }
        Ok(Value::Object(obj))
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let cleaned = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = cleaned.chars().count();
    if count <= max_chars {
        cleaned
    } else {
        let head: String = cleaned.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{head}…")
    }
}

fn parse_unified_hunk_starts(header: &str) -> Option<(u32, u32)> {
    let inner = header.strip_prefix("@@ ")?;
    let mut parts = inner.split_whitespace();
    let old_part = parts.next()?.strip_prefix('-')?;
    let new_part = parts.next()?.strip_prefix('+')?;
    let old_start = old_part.split(',').next()?.parse::<u32>().ok()?;
    let new_start = new_part.split(',').next()?.parse::<u32>().ok()?;
    Some((old_start, new_start))
}
