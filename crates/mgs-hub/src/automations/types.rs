//! Wire and persistence types for Hub automations.
//!
//! Mirrors `src/hub/automation_types.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AutomationSchedule {
    Manual,
    Weekdays {
        time: String,
        #[serde(rename = "timeZone")]
        time_zone: String,
    },
    Daily {
        time: String,
        #[serde(rename = "timeZone")]
        time_zone: String,
    },
    Interval {
        hours: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AutomationAction {
    Digest {
        repos: Vec<String>,
    },
    Changes {
        repos: Vec<String>,
    },
    Ask {
        #[serde(rename = "projectId")]
        project_id: String,
        #[serde(rename = "taskId")]
        task_id: String,
        question: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationInput {
    pub name: String,
    pub schedule: AutomationSchedule,
    pub action: AutomationAction,
    pub enabled: bool,
    pub notify: bool,
    /// Write-only Gitee personal token. Omit on edit to retain the saved credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AutomationItemGroup {
    #[serde(rename = "需求")]
    Requirement,
    #[serde(rename = "Bug")]
    Bug,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationItem {
    pub title: String,
    pub url: String,
    pub group: AutomationItemGroup,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationReport {
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<AutomationItem>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationTrigger {
    Manual,
    Scheduled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationRunStatus {
    Success,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub at: i64,
    pub trigger: AutomationTrigger,
    pub status: AutomationRunStatus,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<AutomationItem>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationNotice {
    pub at: i64,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRule {
    pub id: String,
    pub name: String,
    pub schedule: AutomationSchedule,
    pub action: AutomationAction,
    pub enabled: bool,
    pub notify: bool,
    pub next_at: Option<i64>,
    pub running: bool,
    pub last_run: Option<AutomationRun>,
    pub attention: Option<String>,
    pub notice: Option<AutomationNotice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSeed {
    pub profile_id: String,
    pub project_id: String,
    pub task_id: String,
    pub question: String,
}
