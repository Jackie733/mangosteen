//! Headless viewmodel for the `TaskHeader` bar in `ChatStageView`.
//!
//! Captures inline title editing, branch/worktree badge formatting, derived status pill semantics,
//! model/reasoning effort badge, diff/checks signal pills, provenance links, and quick actions
//! (open in editor/terminal/folder, pin, close/reopen, rewind, handoff, promote, deliver).

use mgs_protocol::runs::AgentRunRecord;
use mgs_protocol::task::{
    TaskBranchMode, TaskDerivedStatus, TaskDetail, TaskHandoffOrigin, TaskHandoffTarget,
    TaskPromotionRecord, TaskStatus,
};
use serde::{Deserialize, Serialize};

use crate::state::RightPanelTab;

/// Semantic tone used to style status pills and header indicator dots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatusPillTone {
    Brand,
    Info,
    Success,
    Warning,
    Danger,
    Neutral,
}

/// Quick actions surfaced in the `TaskHeader` bar and overflow menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HeaderQuickAction {
    Pin,
    Unpin,
    Close,
    Reopen,
    Rewind,
    Handoff,
    Promote,
    Deliver,
    OpenInEditor,
    OpenInTerminal,
    RevealInFolder,
    ToggleRightPanel,
    OpenRightTab(RightPanelTab),
}

/// Compact representation of the active model and reasoning effort for header display.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelBadgeModel {
    pub harness: String,
    pub model: String,
    pub reasoning_effort: Option<String>,
}

impl ModelBadgeModel {
    #[must_use]
    pub fn display_label(&self) -> String {
        match self
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(effort) => format!("{} · {effort}", self.model),
            None => self.model.clone(),
        }
    }
}

/// Summary of latest checks displayed in the header signal pill.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeaderChecksBadge {
    pub all_passed: bool,
    pub stale: bool,
    pub partial: bool,
    pub verified_count: usize,
    pub total_applicable: usize,
}

impl HeaderChecksBadge {
    #[must_use]
    pub fn label(&self) -> String {
        if self.partial && self.all_passed && !self.stale {
            format!("Checks {}/{}", self.verified_count, self.total_applicable)
        } else if !self.all_passed {
            "Checks Failed".to_string()
        } else if self.stale {
            "Checks · Stale".to_string()
        } else {
            "Checks ✓".to_string()
        }
    }

    #[must_use]
    pub fn tone(&self) -> StatusPillTone {
        if !self.all_passed {
            StatusPillTone::Danger
        } else if self.stale {
            StatusPillTone::Warning
        } else if self.partial {
            StatusPillTone::Neutral
        } else {
            StatusPillTone::Success
        }
    }
}

/// Complete headless viewmodel for the task header bar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskHeaderModel {
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub task_id: String,
    pub title: String,
    pub editing_title: bool,
    pub title_draft: String,
    pub is_general: bool,
    pub is_pinned: bool,
    pub is_closed: bool,
    pub is_running: bool,
    pub derived_status: TaskDerivedStatus,
    pub status_label: &'static str,
    pub status_tone: StatusPillTone,
    pub branch_badge: Option<String>,
    pub branch_tooltip: Option<String>,
    pub worktree_path: Option<String>,
    pub model_badge: Option<ModelBadgeModel>,
    pub additions: u64,
    pub deletions: u64,
    pub files_changed: u64,
    pub checks_badge: Option<HeaderChecksBadge>,
    pub handed_off_from: Option<TaskHandoffOrigin>,
    pub handed_off_to: Vec<TaskHandoffTarget>,
    pub promoted_to: Vec<TaskPromotionRecord>,
}

impl TaskHeaderModel {
    /// Builds a [`TaskHeaderModel`] from a full [`TaskDetail`] payload.
    #[must_use]
    pub fn from_task_detail(
        project_id: Option<String>,
        project_name: Option<String>,
        detail: &TaskDetail,
        is_general: bool,
        is_running: bool,
    ) -> Self {
        let state = &detail.state;
        let derived = if is_running && state.status == TaskStatus::Open {
            TaskDerivedStatus::Running
        } else {
            detail.derived_status
        };
        let (status_label, status_tone) = derived_status_pill(derived);

        let (branch_badge, branch_tooltip) = if is_general {
            (
                Some("General Workspace".to_string()),
                Some("General Workspace (non-repository scratch conversation)".to_string()),
            )
        } else {
            format_branch_badge(
                state.worktree.branch_mode,
                state.worktree.enabled,
                state.worktree.branch.as_deref(),
                state.worktree.base_branch.as_deref(),
            )
        };

        let model_badge = latest_model_badge(&state.runs);

        let checks_badge = if is_general {
            None
        } else {
            state.latest_checks.as_ref().map(|chk| {
                let verified_count = chk
                    .results
                    .iter()
                    .filter(|r| {
                        r.passed
                            && r.skipped != Some(true)
                            && r.cancelled != Some(true)
                            && r.outcome != Some(mgs_protocol::task::CheckOutcome::Cancelled)
                    })
                    .count();
                let is_partial =
                    chk.all_passed && chk.partial == Some(true) && !detail.checks_stale;
                let total_applicable = if is_partial {
                    chk.applicable_count.map(|n| n as usize).unwrap_or_else(|| {
                        chk.results
                            .iter()
                            .filter(|r| r.skipped != Some(true))
                            .count()
                    })
                } else {
                    chk.results
                        .iter()
                        .filter(|r| r.skipped != Some(true))
                        .count()
                };
                HeaderChecksBadge {
                    all_passed: chk.all_passed,
                    stale: detail.checks_stale,
                    partial: is_partial,
                    verified_count,
                    total_applicable,
                }
            })
        };

        Self {
            project_id,
            project_name,
            task_id: state.id.clone(),
            title: state.title.clone(),
            editing_title: false,
            title_draft: state.title.clone(),
            is_general,
            is_pinned: state.pinned == Some(true),
            is_closed: state.status == TaskStatus::Closed,
            is_running,
            derived_status: derived,
            status_label,
            status_tone,
            branch_badge,
            branch_tooltip,
            worktree_path: state.worktree.path.clone(),
            model_badge,
            additions: detail.diff_stats.additions,
            deletions: detail.diff_stats.deletions,
            files_changed: detail.diff_stats.files_changed,
            checks_badge,
            handed_off_from: state.handed_off_from.clone(),
            handed_off_to: state.handed_off_to.clone().unwrap_or_default(),
            promoted_to: state.promoted_to.clone().unwrap_or_default(),
        }
    }

    /// Enters inline title editing mode, seeding `title_draft` with the current title.
    pub fn begin_edit_title(&mut self) {
        self.title_draft = self.title.clone();
        self.editing_title = true;
    }

    /// Cancels inline title editing without applying changes.
    pub fn cancel_edit_title(&mut self) {
        self.editing_title = false;
        self.title_draft = self.title.clone();
    }

    /// Commits the draft title if non-empty and different from the current title.
    pub fn commit_edit_title(&mut self, next_raw: &str) -> Option<String> {
        self.editing_title = false;
        let clean = next_raw.trim();
        if clean.is_empty() || clean == self.title {
            self.title_draft = self.title.clone();
            return None;
        }
        self.title = clean.to_string();
        self.title_draft = self.title.clone();
        Some(self.title.clone())
    }

    #[must_use]
    pub fn has_diff_changes(&self) -> bool {
        !self.is_general && (self.files_changed > 0 || self.additions > 0 || self.deletions > 0)
    }

    #[must_use]
    pub fn has_provenance(&self) -> bool {
        self.handed_off_from.is_some()
            || !self.handed_off_to.is_empty()
            || !self.promoted_to.is_empty()
    }

    /// Lists available quick actions in deterministic order for menus and shortcuts.
    #[must_use]
    pub fn available_quick_actions(&self) -> Vec<HeaderQuickAction> {
        let mut actions = Vec::new();
        if self.worktree_path.is_some() && !self.is_general {
            actions.push(HeaderQuickAction::OpenInEditor);
            actions.push(HeaderQuickAction::OpenInTerminal);
            actions.push(HeaderQuickAction::RevealInFolder);
        }
        actions.push(if self.is_pinned {
            HeaderQuickAction::Unpin
        } else {
            HeaderQuickAction::Pin
        });
        if !self.is_closed {
            actions.push(HeaderQuickAction::Rewind);
            actions.push(HeaderQuickAction::Handoff);
            if self.is_general {
                actions.push(HeaderQuickAction::Promote);
            } else {
                actions.push(HeaderQuickAction::Deliver);
            }
            actions.push(HeaderQuickAction::Close);
        } else {
            actions.push(HeaderQuickAction::Reopen);
        }
        actions.push(HeaderQuickAction::ToggleRightPanel);
        actions
    }
}

/// Maps a [`TaskDerivedStatus`] onto its human-readable pill label and semantic tone.
#[must_use]
pub const fn derived_status_pill(status: TaskDerivedStatus) -> (&'static str, StatusPillTone) {
    match status {
        TaskDerivedStatus::NeedsAttention => ("Needs Attention", StatusPillTone::Warning),
        TaskDerivedStatus::Running => ("Running", StatusPillTone::Info),
        TaskDerivedStatus::ChecksFailed => ("Checks Failed", StatusPillTone::Danger),
        TaskDerivedStatus::ReviewConcern => ("Review Concern", StatusPillTone::Warning),
        TaskDerivedStatus::ReadyToDeliver => ("Ready to Deliver", StatusPillTone::Success),
        TaskDerivedStatus::Idle => ("Idle", StatusPillTone::Neutral),
        TaskDerivedStatus::Closed => ("Closed", StatusPillTone::Neutral),
    }
}

/// Formats branch & worktree badge text matching `stage/TaskHeader.tsx`.
#[must_use]
pub fn format_branch_badge(
    branch_mode: Option<TaskBranchMode>,
    worktree_enabled: bool,
    branch: Option<&str>,
    base_branch: Option<&str>,
) -> (Option<String>, Option<String>) {
    let mode = branch_mode.unwrap_or(if worktree_enabled {
        TaskBranchMode::Spawn
    } else {
        TaskBranchMode::MainDir
    });
    match mode {
        TaskBranchMode::Attach => match branch {
            Some(br) => {
                let text = format!("{br} (attach)");
                let tip = match base_branch {
                    Some(base) => format!("Attached branch {br} (base {base})"),
                    None => format!("Attached branch {br}"),
                };
                (Some(text), Some(tip))
            }
            None => (None, None),
        },
        TaskBranchMode::MainDir => {
            let text = match branch {
                Some(br) => format!("main_dir · {br}"),
                None => "main_dir".to_string(),
            };
            let tip = match branch {
                Some(br) => format!("Running directly in main directory ({br})"),
                None => "Running directly in main directory".to_string(),
            };
            (Some(text), Some(tip))
        }
        TaskBranchMode::Spawn => match (branch, base_branch) {
            (Some(br), Some(base)) => (
                Some(format!("{br} → {base}")),
                Some(format!("Isolated worktree {br} → {base}")),
            ),
            (Some(br), None) => (
                Some(br.to_string()),
                Some(format!("Isolated worktree {br}")),
            ),
            (None, _) => (None, None),
        },
    }
}

fn latest_model_badge(runs: &[AgentRunRecord]) -> Option<ModelBadgeModel> {
    let run = runs.last()?;
    let model = run
        .effective_model
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&run.model)
        .to_string();
    Some(ModelBadgeModel {
        harness: run.harness.clone(),
        model,
        reasoning_effort: run.reasoning_effort.clone(),
    })
}

/// Returns the OS-appropriate Chinese label for revealing a worktree folder in the file manager.
#[must_use]
pub const fn reveal_in_folder_label_zh() -> &'static str {
    if cfg!(target_os = "macos") {
        "在访达中显示"
    } else if cfg!(target_os = "windows") {
        "在资源管理器中显示"
    } else {
        "在文件管理器中显示"
    }
}
