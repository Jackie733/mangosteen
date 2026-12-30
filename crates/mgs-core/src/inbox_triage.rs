//! Pure, UI-free inbox triage & deterministic sorting shared across Hub and clients.
//!
//! Mirrors `src/core/inbox_triage.ts`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};

use mgs_protocol::{
    GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME, TaskDerivedStatus, TaskStatus, TaskSummary,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxLiveRunInput {
    pub status: String,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxElicitationInput {
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxProjectInput {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub open_tasks: Vec<TaskSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxGeneralWorkspaceInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub open_tasks: Vec<TaskSummary>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxSourceStateInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub general_workspace: Option<InboxGeneralWorkspaceInput>,
    #[serde(default)]
    pub projects: Vec<InboxProjectInput>,
    #[serde(default)]
    pub active_runs: Vec<InboxLiveRunInput>,
    #[serde(default)]
    pub pending_elicitations: Vec<InboxElicitationInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxTaskItem {
    pub project_id: String,
    pub project_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    pub is_general: bool,
    pub task: TaskSummary,
    pub derived_status: TaskDerivedStatus,
    pub is_running: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxSnapshot {
    pub attention: Vec<InboxTaskItem>,
    pub running: Vec<InboxTaskItem>,
    pub all_active: Vec<InboxTaskItem>,
    pub attention_count: usize,
    pub running_count: usize,
}

/// Numeric priority matching `ATTENTION_PRIORITY` in `src/core/inbox_triage.ts`.
pub const fn attention_priority(status: TaskDerivedStatus) -> u8 {
    status.attention_priority()
}

/// Returns true when `status` belongs in the attention bucket.
pub const fn is_attention_status(status: TaskDerivedStatus) -> bool {
    status.requires_attention()
}

/// Deterministic comparator for inbox items:
/// 1. Attention priority ascending (`needs_attention` < `checks_failed` < `review_concern` < `ready_to_deliver` < `running`)
/// 2. `task.updated_at` descending
/// 3. Stable identity tie-breaker: `(node_id, project_id, task.id)` in ASCII/codepoint order
pub fn compare_inbox_task_items(a: &InboxTaskItem, b: &InboxTaskItem) -> Ordering {
    attention_priority(a.derived_status)
        .cmp(&attention_priority(b.derived_status))
        .then_with(|| b.task.updated_at.cmp(&a.task.updated_at))
        .then_with(|| {
            a.node_id
                .as_deref()
                .unwrap_or("")
                .cmp(b.node_id.as_deref().unwrap_or(""))
        })
        .then_with(|| a.project_id.cmp(&b.project_id))
        .then_with(|| a.task.id.cmp(&b.task.id))
}

/// Aggregates attention and running tasks across projects and the general workspace,
/// optionally overlaying live runs and pending elicitations.
pub fn collect_inbox_tasks(
    hub: Option<&InboxSourceStateInput>,
    live_runs: &BTreeMap<String, InboxLiveRunInput>,
    pending_elicitations: &[InboxElicitationInput],
) -> InboxSnapshot {
    let Some(hub) = hub else {
        return InboxSnapshot::default();
    };

    let mut running_task_keys: HashSet<String> = HashSet::new();
    let mut waiting_task_keys: HashSet<String> = HashSet::new();

    for run in hub.active_runs.iter().chain(live_runs.values()) {
        if run.status == "running" {
            running_task_keys.insert(format!(
                "{}::{}",
                run.project_id.as_deref().unwrap_or(""),
                run.task_id
            ));
            running_task_keys.insert(format!("::{}", run.task_id));
        }
    }
    for item in hub
        .pending_elicitations
        .iter()
        .chain(pending_elicitations.iter())
    {
        waiting_task_keys.insert(format!(
            "{}::{}",
            item.project_id.as_deref().unwrap_or(""),
            item.task_id
        ));
        waiting_task_keys.insert(format!("::{}", item.task_id));
    }

    let mut attention: Vec<InboxTaskItem> = Vec::new();
    let mut running: Vec<InboxTaskItem> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut ingest = |project_id: &str,
                      project_name: &str,
                      tasks: &[TaskSummary],
                      is_general: bool,
                      node_id: Option<&str>,
                      node_name: Option<&str>| {
        for task in tasks {
            if task.status != TaskStatus::Open {
                continue;
            }
            let dedup_key = format!("{project_id}::{}", task.id);
            if !seen.insert(dedup_key.clone()) {
                continue;
            }

            let has_live_waiting = waiting_task_keys.contains(&dedup_key)
                || task.waiting_elicitation_count > 0
                || task.derived_status == TaskDerivedStatus::NeedsAttention;
            let has_live_run = running_task_keys.contains(&dedup_key)
                || task.is_running
                || task.derived_status == TaskDerivedStatus::Running;

            let effective_status = if has_live_waiting {
                TaskDerivedStatus::NeedsAttention
            } else if is_attention_status(task.derived_status) {
                task.derived_status
            } else if has_live_run {
                TaskDerivedStatus::Running
            } else {
                task.derived_status
            };

            let entry = InboxTaskItem {
                project_id: project_id.to_string(),
                project_name: project_name.to_string(),
                node_id: node_id.map(ToString::to_string),
                node_name: node_name.map(ToString::to_string),
                is_general,
                task: task.clone(),
                derived_status: effective_status,
                is_running: has_live_run,
            };

            if is_attention_status(effective_status) {
                attention.push(entry);
            } else if has_live_run {
                running.push(entry);
            }
        }
    };

    if let Some(gw) = &hub.general_workspace {
        let gw_id = gw.id.as_deref().unwrap_or(GENERAL_WORKSPACE_ID);
        let gw_name = gw
            .name
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(GENERAL_WORKSPACE_NAME);
        ingest(gw_id, gw_name, &gw.open_tasks, true, None, None);
    }

    for project in &hub.projects {
        ingest(
            &project.id,
            &project.name,
            &project.open_tasks,
            false,
            project.node_id.as_deref(),
            project.node_name.as_deref(),
        );
    }

    attention.sort_by(compare_inbox_task_items);
    running.sort_by(compare_inbox_task_items);

    let attention_count = attention.len();
    let running_count = running.len();
    let mut all_active = Vec::with_capacity(attention_count + running_count);
    all_active.extend(attention.iter().cloned());
    all_active.extend(running.iter().cloned());

    InboxSnapshot {
        attention,
        running,
        all_active,
        attention_count,
        running_count,
    }
}
