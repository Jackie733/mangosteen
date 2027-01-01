//! Pure-Rust viewmodel for `BranchWorkspacePicker` (spawn / attach / main_dir + base branch).
//!
//! Full parity with `src/web/components/mangosteen/BranchWorkspacePicker.tsx`.

use mgs_protocol::task::{BranchRefSource, TaskBranchMode};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::state::LastBranchChoice;

/// A single local or remote Git branch item returned by `/api/project/branches`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBranchOption {
    pub name: String,
    pub source: BranchRefSource,
    pub remote_name: Option<String>,
    pub is_current: bool,
    pub is_default: bool,
    /// `"main"` or `"worktree"` when checked out.
    pub checked_out_in: Option<String>,
    pub checked_out_task_id: Option<String>,
    pub checked_out_task_title: Option<String>,
    pub remote_only: bool,
    pub same_as_local: bool,
    pub subject: String,
}

/// Active worktree execution mode + branch selection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchWorkspaceSelection {
    pub branch_mode: TaskBranchMode,
    pub branch: String,
    pub branch_source: BranchRefSource,
}

impl BranchWorkspaceSelection {
    #[must_use]
    pub fn pill_branch_label(&self) -> String {
        if self.branch_source == BranchRefSource::Remote {
            format!("origin/{}", self.branch)
        } else {
            self.branch.clone()
        }
    }

    #[must_use]
    pub const fn mode_short_label(&self) -> &'static str {
        match self.branch_mode {
            TaskBranchMode::Spawn => "Worktree",
            TaskBranchMode::Attach => "Attach",
            TaskBranchMode::MainDir => "Main Dir",
        }
    }

    #[must_use]
    pub const fn mode_api_str(&self) -> &'static str {
        match self.branch_mode {
            TaskBranchMode::Spawn => "spawn",
            TaskBranchMode::Attach => "attach",
            TaskBranchMode::MainDir => "main_dir",
        }
    }

    #[must_use]
    pub const fn use_worktree(&self) -> bool {
        !matches!(self.branch_mode, TaskBranchMode::MainDir)
    }

    #[must_use]
    pub fn to_last_branch_choice(&self) -> LastBranchChoice {
        LastBranchChoice {
            branch_mode: self.mode_api_str().to_string(),
            branch_name: Some(self.branch.clone()),
            use_worktree: self.use_worktree(),
        }
    }

    #[must_use]
    pub fn from_last_branch_choice(choice: &LastBranchChoice) -> Option<Self> {
        let branch = choice.branch_name.as_deref()?.trim();
        if branch.is_empty() {
            return None;
        }
        let mode = match choice.branch_mode.as_str() {
            "attach" => TaskBranchMode::Attach,
            "main_dir" => TaskBranchMode::MainDir,
            _ if !choice.use_worktree => TaskBranchMode::MainDir,
            _ => TaskBranchMode::Spawn,
        };
        Some(Self {
            branch_mode: mode,
            branch: branch.to_string(),
            branch_source: BranchRefSource::Local,
        })
    }
}

/// Outcome of clicking a branch row under the currently selected mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BranchSelectOutcome {
    Selected {
        selection: BranchWorkspaceSelection,
        notice: Option<String>,
    },
    Blocked {
        reason: String,
    },
}

/// Filtered branch buckets for rendering the picker popover.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FilteredBranchBuckets {
    pub pinned_local: Vec<ProjectBranchOption>,
    pub other_local: Vec<ProjectBranchOption>,
    pub remote: Vec<ProjectBranchOption>,
}

/// Pure-Rust viewmodel for `BranchWorkspacePicker`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchWorkspacePickerModel {
    pub open: bool,
    pub query: String,
    pub active_mode: TaskBranchMode,
    pub current_branch: Option<String>,
    pub default_branch: Option<String>,
    pub local: Vec<ProjectBranchOption>,
    pub remote: Vec<ProjectBranchOption>,
    pub selection: Option<BranchWorkspaceSelection>,
    pub last_notice: Option<String>,
}

impl Default for BranchWorkspacePickerModel {
    fn default() -> Self {
        Self::new()
    }
}

impl BranchWorkspacePickerModel {
    #[must_use]
    pub fn new() -> Self {
        Self {
            open: false,
            query: String::new(),
            active_mode: TaskBranchMode::Spawn,
            current_branch: None,
            default_branch: None,
            local: Vec::new(),
            remote: Vec::new(),
            selection: None,
            last_notice: None,
        }
    }

    /// Hydrates branch lists from `DesktopAppController::list_branches` JSON response.
    pub fn load_from_json(&mut self, payload: &Value, remembered: Option<&LastBranchChoice>) {
        self.current_branch = payload
            .get("currentBranch")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.default_branch = payload
            .get("defaultBranch")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        self.local = parse_branch_array(payload.get("local"), BranchRefSource::Local);
        self.remote = parse_branch_array(payload.get("remote"), BranchRefSource::Remote);

        if self.selection.is_none() {
            if let Some(rem) =
                remembered.and_then(BranchWorkspaceSelection::from_last_branch_choice)
            {
                self.active_mode = rem.branch_mode;
                self.selection = Some(rem);
            } else if let Some(base) = self
                .current_branch
                .clone()
                .or_else(|| self.default_branch.clone())
                .or_else(|| self.local.first().map(|b| b.name.clone()))
            {
                self.active_mode = TaskBranchMode::Spawn;
                self.selection = Some(BranchWorkspaceSelection {
                    branch_mode: TaskBranchMode::Spawn,
                    branch: base,
                    branch_source: BranchRefSource::Local,
                });
            }
        }
    }

    /// Switches execution mode (`Spawn` / `Attach` / `MainDir`), enforcing worktree occupancy
    /// safety rules identically to `BranchWorkspacePicker.tsx`.
    pub fn switch_mode(&mut self, mode: TaskBranchMode) -> Option<BranchWorkspaceSelection> {
        self.active_mode = mode;
        let cur_branch = self
            .selection
            .as_ref()
            .map(|s| s.branch.clone())
            .or_else(|| self.current_branch.clone())
            .or_else(|| self.default_branch.clone())?;
        let cur_source = self
            .selection
            .as_ref()
            .map(|s| s.branch_source)
            .unwrap_or(BranchRefSource::Local);

        match mode {
            TaskBranchMode::Spawn => {
                let next = BranchWorkspaceSelection {
                    branch_mode: TaskBranchMode::Spawn,
                    branch: cur_branch,
                    branch_source: cur_source,
                };
                self.selection = Some(next.clone());
                Some(next)
            }
            TaskBranchMode::MainDir => {
                let local_item = self.local.iter().find(|b| b.name == cur_branch);
                if cur_source == BranchRefSource::Local
                    && local_item.is_some_and(|b| b.checked_out_in.as_deref() != Some("worktree"))
                {
                    let next = BranchWorkspaceSelection {
                        branch_mode: TaskBranchMode::MainDir,
                        branch: cur_branch,
                        branch_source: BranchRefSource::Local,
                    };
                    self.selection = Some(next.clone());
                    return Some(next);
                }
                if cur_source == BranchRefSource::Remote
                    && self
                        .remote
                        .iter()
                        .any(|b| b.name == cur_branch && b.remote_only)
                {
                    let next = BranchWorkspaceSelection {
                        branch_mode: TaskBranchMode::MainDir,
                        branch: cur_branch,
                        branch_source: BranchRefSource::Remote,
                    };
                    self.selection = Some(next.clone());
                    return Some(next);
                }
                if let Some(cur) = self.current_branch.clone() {
                    let next = BranchWorkspaceSelection {
                        branch_mode: TaskBranchMode::MainDir,
                        branch: cur,
                        branch_source: BranchRefSource::Local,
                    };
                    self.selection = Some(next.clone());
                    return Some(next);
                }
                None
            }
            TaskBranchMode::Attach => {
                if cur_source == BranchRefSource::Local {
                    if self
                        .local
                        .iter()
                        .any(|b| b.name == cur_branch && b.checked_out_in.is_none())
                    {
                        let next = BranchWorkspaceSelection {
                            branch_mode: TaskBranchMode::Attach,
                            branch: cur_branch,
                            branch_source: BranchRefSource::Local,
                        };
                        self.selection = Some(next.clone());
                        return Some(next);
                    }
                } else if self
                    .remote
                    .iter()
                    .any(|b| b.name == cur_branch && b.remote_only)
                {
                    let next = BranchWorkspaceSelection {
                        branch_mode: TaskBranchMode::Attach,
                        branch: cur_branch,
                        branch_source: BranchRefSource::Remote,
                    };
                    self.selection = Some(next.clone());
                    return Some(next);
                }
                None
            }
        }
    }

    /// Selects a branch option under `self.active_mode`, returning either `Selected` (with
    /// optional auto-fallback notice) or `Blocked` when occupied by another worktree.
    pub fn select_branch(&mut self, item: &ProjectBranchOption) -> BranchSelectOutcome {
        match self.active_mode {
            TaskBranchMode::Attach => {
                if item.source == BranchRefSource::Local
                    && item.checked_out_in.as_deref() == Some("main")
                {
                    let selection = BranchWorkspaceSelection {
                        branch_mode: TaskBranchMode::MainDir,
                        branch: item.name.clone(),
                        branch_source: BranchRefSource::Local,
                    };
                    let notice = format!(
                        "Branch {} is checked out in main dir; switched to Main Dir mode.",
                        item.name
                    );
                    self.active_mode = TaskBranchMode::MainDir;
                    self.selection = Some(selection.clone());
                    self.last_notice = Some(notice.clone());
                    self.open = false;
                    return BranchSelectOutcome::Selected {
                        selection,
                        notice: Some(notice),
                    };
                }
                if item.source == BranchRefSource::Local
                    && item.checked_out_in.as_deref() == Some("worktree")
                {
                    let reason = match item.checked_out_task_title.as_deref() {
                        Some(title) => format!(
                            "Branch {} is already checked out by task \"{title}\"; use Spawn Worktree instead.",
                            item.name
                        ),
                        None => format!(
                            "Branch {} is already checked out in another worktree.",
                            item.name
                        ),
                    };
                    self.last_notice = Some(reason.clone());
                    return BranchSelectOutcome::Blocked { reason };
                }
                if item.source == BranchRefSource::Remote && !item.remote_only {
                    let reason = format!(
                        "Local branch {} already exists; select the local branch or use Spawn Worktree.",
                        item.name
                    );
                    self.last_notice = Some(reason.clone());
                    return BranchSelectOutcome::Blocked { reason };
                }
            }
            TaskBranchMode::MainDir => {
                if item.source == BranchRefSource::Local
                    && item.checked_out_in.as_deref() == Some("worktree")
                {
                    let reason = format!(
                        "Branch {} is occupied by another worktree and cannot be checked out in Main Dir.",
                        item.name
                    );
                    self.last_notice = Some(reason.clone());
                    return BranchSelectOutcome::Blocked { reason };
                }
                if item.source == BranchRefSource::Remote && !item.remote_only {
                    let reason = format!(
                        "Local branch {} already exists; select the local branch directly.",
                        item.name
                    );
                    self.last_notice = Some(reason.clone());
                    return BranchSelectOutcome::Blocked { reason };
                }
            }
            TaskBranchMode::Spawn => {}
        }

        let selection = BranchWorkspaceSelection {
            branch_mode: self.active_mode,
            branch: item.name.clone(),
            branch_source: item.source,
        };
        self.selection = Some(selection.clone());
        self.last_notice = None;
        self.open = false;
        BranchSelectOutcome::Selected {
            selection,
            notice: None,
        }
    }

    /// Filters local and remote branches into pinned local, other local, and remote buckets.
    #[must_use]
    pub fn filtered_buckets(&self) -> FilteredBranchBuckets {
        let q = self.query.trim().to_ascii_lowercase();
        let mut pinned_local = Vec::new();
        let mut other_local = Vec::new();
        for b in &self.local {
            if !branch_matches_query(b, &q) {
                continue;
            }
            if b.is_current || b.is_default {
                pinned_local.push(b.clone());
            } else {
                other_local.push(b.clone());
            }
        }
        let remote = self
            .remote
            .iter()
            .filter(|b| {
                if !branch_matches_query(b, &q) {
                    return false;
                }
                if !b.same_as_local {
                    return true;
                }
                let is_selected_remote = self.selection.as_ref().is_some_and(|s| {
                    s.branch_source == BranchRefSource::Remote && s.branch == b.name
                });
                is_selected_remote || q.contains("origin/")
            })
            .cloned()
            .collect();

        FilteredBranchBuckets {
            pinned_local,
            other_local,
            remote,
        }
    }

    /// Returns all filtered branches flattened in display order (`pinned_local`, `other_local`, `remote`).
    #[must_use]
    pub fn flat_filtered_options(&self) -> Vec<ProjectBranchOption> {
        let buckets = self.filtered_buckets();
        buckets
            .pinned_local
            .into_iter()
            .chain(buckets.other_local)
            .chain(buckets.remote)
            .collect()
    }

    /// Returns `true` if `item` matches the active branch selection.
    #[must_use]
    pub fn is_selected(&self, item: &ProjectBranchOption) -> bool {
        self.selection
            .as_ref()
            .is_some_and(|s| s.branch == item.name && s.branch_source == item.source)
    }

    #[must_use]
    pub fn trigger_label(&self) -> String {
        if let Some(sel) = &self.selection {
            format!("{} · {}", sel.mode_short_label(), sel.pill_branch_label())
        } else if let Some(br) = self
            .current_branch
            .as_deref()
            .or(self.default_branch.as_deref())
        {
            format!("Worktree · {br}")
        } else {
            "Worktree".to_string()
        }
    }
}

fn branch_matches_query(item: &ProjectBranchOption, query_lower: &str) -> bool {
    if query_lower.is_empty() {
        return true;
    }
    let remote_prefixed = item
        .remote_name
        .as_deref()
        .map(|r| format!("{r}/{}", item.name))
        .unwrap_or_default();
    let hay = format!("{} {} {}", item.name, remote_prefixed, item.subject).to_ascii_lowercase();
    hay.contains(query_lower)
}

fn parse_branch_array(
    val: Option<&Value>,
    default_source: BranchRefSource,
) -> Vec<ProjectBranchOption> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let name = obj.get("name")?.as_str()?.to_string();
            let source = match obj.get("source").and_then(Value::as_str) {
                Some("remote") => BranchRefSource::Remote,
                Some("local") => BranchRefSource::Local,
                _ => default_source,
            };
            Some(ProjectBranchOption {
                name,
                source,
                remote_name: obj
                    .get("remoteName")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                is_current: obj
                    .get("isCurrent")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                is_default: obj
                    .get("isDefault")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                checked_out_in: obj
                    .get("checkedOutIn")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                checked_out_task_id: obj
                    .get("checkedOutTaskId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                checked_out_task_title: obj
                    .get("checkedOutTaskTitle")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                remote_only: obj
                    .get("remoteOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                same_as_local: obj
                    .get("sameAsLocal")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                subject: obj
                    .get("subject")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            })
        })
        .collect()
}
