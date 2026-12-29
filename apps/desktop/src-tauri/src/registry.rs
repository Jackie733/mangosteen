use crate::bridge::{BridgeRouteMode, BridgeState};
use crate::profiles::{DesktopConfig, HubProfile, HubProfileKind};
use crate::provisioner::{query_wsl_keepalive_status, WslKeepaliveStatus};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionStatus {
    #[default]
    Idle,
    Connecting,
    Online,
    Offline,
    AuthRequired,
    IdentityMismatch,
    UpgradeRequired,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalServiceStatus {
    /// `"running" | "stopped" | "unreachable" | "unknown"`
    pub state: String,
    pub detail: Option<String>,
    pub version: Option<String>,
    pub pid: Option<u32>,
}

impl Default for LocalServiceStatus {
    fn default() -> Self {
        Self {
            state: "unknown".to_string(),
            detail: None,
            version: None,
            pid: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectConnectionStatus {
    pub state: ConnectionStatus,
    pub detail: Option<String>,
    /// `"loopback" | "wsl_loopback" | "ssh_tunnel" | "direct_http"`
    pub via: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MobileExportStatus {
    /// `"connected" | "disconnected" | "disabled" | "unsupported" | "unknown"`
    pub state: String,
    pub enabled: bool,
    pub connected: bool,
    pub node_id: Option<String>,
    pub hub_url: Option<String>,
    pub error: Option<String>,
}

impl Default for MobileExportStatus {
    fn default() -> Self {
        Self {
            state: "unknown".to_string(),
            enabled: false,
            connected: false,
            node_id: None,
            hub_url: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProjectSummary {
    pub profile_id: String,
    pub runtime_id: Option<String>,
    pub profile_name: String,
    pub id: String,
    pub name: String,
    pub root: String,
    pub is_general: bool,
    pub initialized: bool,
    pub is_git_repo: bool,
    pub open_count: u64,
    pub attention_count: u64,
    pub running_count: u64,
    pub online: bool,
    pub stale: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInboxTaskItem {
    pub profile_id: String,
    pub runtime_id: String,
    pub profile_name: String,
    pub generation: u64,
    pub project_id: String,
    pub project_name: String,
    pub is_general: bool,
    pub task_id: String,
    pub title: String,
    pub derived_status: String,
    pub is_running: bool,
    pub updated_at: u64,
    pub attention_reason: Option<String>,
    pub waiting_elicitation_count: u64,
    pub task: Value,
    #[serde(skip)]
    pub source_order: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInboxSnapshot {
    pub attention: Vec<WorkspaceInboxTaskItem>,
    pub running: Vec<WorkspaceInboxTaskItem>,
    pub all_active: Vec<WorkspaceInboxTaskItem>,
    pub attention_count: usize,
    pub running_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceElicitationItem {
    pub profile_id: String,
    pub runtime_id: String,
    pub profile_name: String,
    pub generation: u64,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub task_id: Option<String>,
    pub task_title: Option<String>,
    pub run_id: String,
    pub elicitation_id: String,
    pub message: String,
    pub mode: Option<String>,
    pub fields: Vec<Value>,
    pub created_at: Option<u64>,
    pub raw: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSourceSnapshot {
    pub profile_id: String,
    pub runtime_id: Option<String>,
    pub observed_runtime_id: Option<String>,
    pub name: String,
    pub kind: HubProfileKind,
    pub url: String,
    pub wsl_distro: Option<String>,
    pub ssh_target: Option<String>,
    pub use_ssh_tunnel: bool,
    pub generation: u64,
    pub status: ConnectionStatus,
    pub stale: bool,
    pub last_seen_at: Option<u64>,
    pub error: Option<String>,
    pub hub_version: Option<String>,
    pub capabilities: Vec<String>,
    pub bridge_url: Option<String>,
    pub legacy_aggregated_url: Option<String>,
    pub api_base_url: String,
    pub aggregated_api_base_url: String,
    pub local_service_status: LocalServiceStatus,
    pub direct_status: DirectConnectionStatus,
    pub mobile_export_status: MobileExportStatus,
    pub keepalive_status: WslKeepaliveStatus,
    pub projects: Vec<WorkspaceProjectSummary>,
    pub inbox: WorkspaceInboxSnapshot,
    pub tasks: Vec<WorkspaceInboxTaskItem>,
    pub elicitations: Vec<WorkspaceElicitationItem>,
}

#[derive(Debug, Clone)]
pub struct SourceOnlineUpdate {
    pub runtime_id: String,
    pub effective_url: String,
    pub hub_version: Option<String>,
    pub capabilities: Vec<String>,
    pub pid: Option<u32>,
    pub projects: Vec<WorkspaceProjectSummary>,
    pub inbox: WorkspaceInboxSnapshot,
    pub tasks: Vec<WorkspaceInboxTaskItem>,
    pub elicitations: Vec<WorkspaceElicitationItem>,
    pub mobile_export_status: MobileExportStatus,
    pub keepalive_status: WslKeepaliveStatus,
    pub node_runtime_aliases: HashMap<String, String>,
    pub seen_at: u64,
}

#[derive(Debug, Clone)]
pub struct ConnectionRuntimeMeta {
    pub status: ConnectionStatus,
    pub runtime_id: Option<String>,
    pub observed_runtime_id: Option<String>,
    pub generation: u64,
    pub last_seen_at: Option<u64>,
    pub error: Option<String>,
    pub effective_url: Option<String>,
    pub has_active_watcher: bool,
}

struct ProfileConnectionEntry {
    runtime_id: Option<String>,
    observed_runtime_id: Option<String>,
    generation: u64,
    status: ConnectionStatus,
    last_seen_at: Option<u64>,
    error: Option<String>,
    hub_version: Option<String>,
    capabilities: Vec<String>,
    effective_url: Option<String>,
    local_service_status: LocalServiceStatus,
    mobile_export_status: MobileExportStatus,
    keepalive_status: WslKeepaliveStatus,
    projects: Vec<WorkspaceProjectSummary>,
    inbox: WorkspaceInboxSnapshot,
    tasks: Vec<WorkspaceInboxTaskItem>,
    elicitations: Vec<WorkspaceElicitationItem>,
    node_runtime_aliases: HashMap<String, String>,
    watcher_stop_tx: Option<watch::Sender<bool>>,
    refresh_tx: Option<mpsc::UnboundedSender<()>>,
}

impl ProfileConnectionEntry {
    fn new(runtime_id: Option<String>) -> Self {
        Self {
            runtime_id,
            observed_runtime_id: None,
            generation: 0,
            status: ConnectionStatus::Idle,
            last_seen_at: None,
            error: None,
            hub_version: None,
            capabilities: Vec::new(),
            effective_url: None,
            local_service_status: LocalServiceStatus::default(),
            mobile_export_status: MobileExportStatus::default(),
            keepalive_status: WslKeepaliveStatus::default(),
            projects: Vec::new(),
            inbox: WorkspaceInboxSnapshot::default(),
            tasks: Vec::new(),
            elicitations: Vec::new(),
            node_runtime_aliases: HashMap::new(),
            watcher_stop_tx: None,
            refresh_tx: None,
        }
    }

    fn degrade_to_stale_offline(&mut self, status: ConnectionStatus, err: Option<String>) {
        self.status = status;
        self.error = err;
        self.inbox = WorkspaceInboxSnapshot::default();
        self.tasks.clear();
        self.elicitations.clear();
        for p in &mut self.projects {
            p.online = false;
            p.stale = true;
            p.open_count = 0;
            p.attention_count = 0;
            p.running_count = 0;
        }
        if matches!(status, ConnectionStatus::Offline) {
            self.local_service_status.state = "unreachable".to_string();
            self.local_service_status.detail = self.error.clone();
        }
    }
}

pub fn direct_via_label(profile: &HubProfile) -> &'static str {
    match profile.kind {
        HubProfileKind::LocalWsl => "wsl_loopback",
        HubProfileKind::LocalMac | HubProfileKind::LocalWindows => "loopback",
        HubProfileKind::RemoteSsh if profile.use_ssh_tunnel => "ssh_tunnel",
        HubProfileKind::RemoteSsh | HubProfileKind::ManualUrl => {
            if crate::provisioner::is_loopback_hub_url(&profile.url) {
                "loopback"
            } else {
                "direct_http"
            }
        }
    }
}

pub fn attention_priority(status: &str) -> u8 {
    match status {
        "needs_attention" => 0,
        "checks_failed" => 1,
        "review_concern" => 2,
        "ready_to_deliver" => 3,
        "running" => 4,
        "idle" => 5,
        "closed" => 6,
        _ => 7,
    }
}

pub fn is_attention_status(status: &str) -> bool {
    matches!(
        status,
        "needs_attention" | "checks_failed" | "review_concern" | "ready_to_deliver"
    )
}

/// Deduplicates tray badge count across online joined sources by `(runtimeId, projectId, taskId)`.
/// Pending elicitations belonging to an already-counted task are merged into that task rather than double-counted.
pub fn compute_deduplicated_badge_count(sources: &[WorkspaceSourceSnapshot]) -> u32 {
    let mut keys: HashSet<(String, String, String)> = HashSet::new();
    for source in sources {
        if source.status != ConnectionStatus::Online {
            continue;
        }
        for item in &source.inbox.attention {
            keys.insert((
                item.runtime_id.clone(),
                item.project_id.clone(),
                item.task_id.clone(),
            ));
        }
        for elicit in &source.elicitations {
            let proj = elicit.project_id.clone().unwrap_or_default();
            let tid = elicit
                .task_id
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("elicitation:{}", elicit.elicitation_id));
            keys.insert((elicit.runtime_id.clone(), proj, tid));
        }
    }
    keys.len() as u32
}

/// Merges per-source triaged inboxes across all online joined sources.
/// Keeps same-named tasks from distinct runtimes as separate rows, sorts by attention priority,
/// `updatedAt` descending, preserving intra-device order for same-runtime ties and breaking
/// cross-device ties deterministically by `(runtimeId, projectId, taskId)`.
pub fn merge_workspace_items(
    sources: &[WorkspaceSourceSnapshot],
) -> (
    Vec<WorkspaceInboxTaskItem>,
    Vec<WorkspaceInboxTaskItem>,
    Vec<WorkspaceElicitationItem>,
) {
    let mut attention = Vec::new();
    let mut running = Vec::new();
    let mut elicitations = Vec::new();
    let mut seen_att: HashSet<(String, String, String)> = HashSet::new();
    let mut seen_run: HashSet<(String, String, String)> = HashSet::new();
    let mut seen_elicit: HashSet<(String, String, String)> = HashSet::new();

    for source in sources {
        if source.status != ConnectionStatus::Online {
            continue;
        }
        for item in &source.inbox.attention {
            let key = (
                item.runtime_id.clone(),
                item.project_id.clone(),
                item.task_id.clone(),
            );
            if seen_att.insert(key) {
                attention.push(item.clone());
            }
        }
        for item in &source.inbox.running {
            let key = (
                item.runtime_id.clone(),
                item.project_id.clone(),
                item.task_id.clone(),
            );
            if !seen_att.contains(&key) && seen_run.insert(key) {
                running.push(item.clone());
            }
        }
        for e in &source.elicitations {
            let key = (
                e.runtime_id.clone(),
                e.run_id.clone(),
                e.elicitation_id.clone(),
            );
            if seen_elicit.insert(key) {
                elicitations.push(e.clone());
            }
        }
    }

    attention.sort_by(|a, b| {
        attention_priority(&a.derived_status)
            .cmp(&attention_priority(&b.derived_status))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| {
                if a.runtime_id == b.runtime_id {
                    a.source_order.cmp(&b.source_order)
                } else {
                    a.runtime_id.cmp(&b.runtime_id)
                }
            })
            .then_with(|| a.project_id.cmp(&b.project_id))
            .then_with(|| a.task_id.cmp(&b.task_id))
    });

    running.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| {
                if a.runtime_id == b.runtime_id {
                    a.source_order.cmp(&b.source_order)
                } else {
                    a.runtime_id.cmp(&b.runtime_id)
                }
            })
            .then_with(|| a.project_id.cmp(&b.project_id))
            .then_with(|| a.task_id.cmp(&b.task_id))
    });

    elicitations.sort_by(|a, b| {
        b.created_at
            .unwrap_or(0)
            .cmp(&a.created_at.unwrap_or(0))
            .then_with(|| a.runtime_id.cmp(&b.runtime_id))
            .then_with(|| a.run_id.cmp(&b.run_id))
            .then_with(|| a.elicitation_id.cmp(&b.elicitation_id))
    });

    (attention, running, elicitations)
}

/// Merges all open tasks across all online non-stale joined sources, deduplicating by
/// `(runtimeId, projectId, taskId)` and sorting by `updatedAt` descending with deterministic
/// `(runtimeId, projectId, taskId)` tie-breaking.
pub fn merge_workspace_tasks(sources: &[WorkspaceSourceSnapshot]) -> Vec<WorkspaceInboxTaskItem> {
    let mut merged = Vec::new();
    let mut seen: HashSet<(String, String, String)> = HashSet::new();

    for source in sources {
        if source.status != ConnectionStatus::Online || source.stale {
            continue;
        }
        for item in &source.tasks {
            let key = (
                item.runtime_id.clone(),
                item.project_id.clone(),
                item.task_id.clone(),
            );
            if seen.insert(key) {
                merged.push(item.clone());
            }
        }
    }

    merged.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.runtime_id.cmp(&b.runtime_id))
            .then_with(|| a.project_id.cmp(&b.project_id))
            .then_with(|| a.task_id.cmp(&b.task_id))
    });

    merged
}

/// Parses a local-scoped `/api/hub/state?scope=local` (+ optional `/api/hub/attention?scope=local`
/// and `/api/hub/node-export`) JSON payload into normalized per-source snapshots.
pub fn parse_source_snapshot_payload(
    profile_id: &str,
    profile_name: &str,
    runtime_id: &str,
    generation: u64,
    state_json: &Value,
    attention_json: Option<&Value>,
    node_export_json: Option<&Value>,
) -> (
    Vec<WorkspaceProjectSummary>,
    WorkspaceInboxSnapshot,
    Vec<WorkspaceInboxTaskItem>,
    Vec<WorkspaceElicitationItem>,
    MobileExportStatus,
) {
    let mut projects = Vec::new();
    let mut project_names: HashMap<String, String> = HashMap::new();

    if let Some(gw) = state_json.get("generalWorkspace").filter(|v| v.is_object()) {
        let id = gw
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("__general__")
            .to_string();
        let name = gw
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("通用对话")
            .to_string();
        let root = gw
            .get("root")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        project_names.insert(id.clone(), name.clone());
        projects.push(WorkspaceProjectSummary {
            profile_id: profile_id.to_string(),
            runtime_id: Some(runtime_id.to_string()),
            profile_name: profile_name.to_string(),
            id,
            name,
            root,
            is_general: true,
            initialized: true,
            is_git_repo: false,
            open_count: gw.get("openCount").and_then(|v| v.as_u64()).unwrap_or(0),
            attention_count: gw.get("attentionCount").and_then(|v| v.as_u64()).unwrap_or(0),
            running_count: gw.get("runningCount").and_then(|v| v.as_u64()).unwrap_or(0),
            online: true,
            stale: false,
        });
    }

    if let Some(arr) = state_json.get("projects").and_then(|v| v.as_array()) {
        for p in arr {
            // Defensive isolation: never ingest remote-proxied projects even if a server leaks them.
            if let Some(nid) = p.get("nodeId").and_then(|v| v.as_str()) {
                if !nid.is_empty() && nid != "local" {
                    continue;
                }
            }
            let Some(id) = p.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            if id.contains("::") {
                continue;
            }
            let name = p.get("name").and_then(|v| v.as_str()).unwrap_or(id).to_string();
            let root = p.get("root").and_then(|v| v.as_str()).unwrap_or("").to_string();
            project_names.insert(id.to_string(), name.clone());
            projects.push(WorkspaceProjectSummary {
                profile_id: profile_id.to_string(),
                runtime_id: Some(runtime_id.to_string()),
                profile_name: profile_name.to_string(),
                id: id.to_string(),
                name,
                root,
                is_general: false,
                initialized: p.get("initialized").and_then(|v| v.as_bool()).unwrap_or(true),
                is_git_repo: p.get("isGitRepo").and_then(|v| v.as_bool()).unwrap_or(false),
                open_count: p.get("openCount").and_then(|v| v.as_u64()).unwrap_or(0),
                attention_count: p.get("attentionCount").and_then(|v| v.as_u64()).unwrap_or(0),
                running_count: p.get("runningCount").and_then(|v| v.as_u64()).unwrap_or(0),
                online: true,
                stale: false,
            });
        }
    }

    // Parse elicitations (prefer dedicated `/api/hub/attention?scope=local` which includes projectName & taskTitle).
    let raw_elicits = attention_json
        .and_then(|a| a.get("elicitations"))
        .and_then(|v| v.as_array())
        .or_else(|| {
            state_json
                .get("pendingElicitations")
                .and_then(|v| v.as_array())
        });

    let mut elicitations = Vec::new();
    if let Some(items) = raw_elicits {
        for raw in items {
            if let Some(nid) = raw.get("nodeId").and_then(|v| v.as_str()) {
                if !nid.is_empty() && nid != "local" {
                    continue;
                }
            }
            let Some(run_id) = raw.get("runId").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(elicitation_id) = raw.get("elicitationId").and_then(|v| v.as_str()) else {
                continue;
            };
            let project_id = raw
                .get("projectId")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            if project_id.as_deref().is_some_and(|p| p.contains("::")) {
                continue;
            }
            let project_name = raw
                .get("projectName")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .or_else(|| {
                    project_id
                        .as_deref()
                        .and_then(|pid| project_names.get(pid).cloned())
                });
            let task_id = raw
                .get("taskId")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let task_title = raw
                .get("taskTitle")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let message = raw
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("AI 正在等待你的输入")
                .to_string();
            let mode = raw
                .get("mode")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let fields = raw
                .get("fields")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let created_at = raw
                .get("createdAt")
                .or_else(|| raw.get("at"))
                .and_then(|v| v.as_u64());

            elicitations.push(WorkspaceElicitationItem {
                profile_id: profile_id.to_string(),
                runtime_id: runtime_id.to_string(),
                profile_name: profile_name.to_string(),
                generation,
                project_id,
                project_name,
                task_id,
                task_title,
                run_id: run_id.to_string(),
                elicitation_id: elicitation_id.to_string(),
                message,
                mode,
                fields,
                created_at,
                raw: raw.clone(),
            });
        }
    }

    // Parse inbox: prefer backend's pre-triaged `state_json.inbox` (shared `collectInboxTasks`),
    // with resilient fallback if omitted.
    let inbox = if let Some(inbox_obj) = state_json.get("inbox").filter(|v| v.is_object()) {
        parse_backend_inbox(profile_id, profile_name, runtime_id, generation, inbox_obj)
    } else {
        derive_fallback_inbox(
            profile_id,
            profile_name,
            runtime_id,
            generation,
            state_json,
            &elicitations,
        )
    };

    // Extract ALL open tasks across `generalWorkspace.openTasks` and `projects[*].openTasks`,
    // deduplicating by `(runtimeId, projectId, taskId)` and overlaying live inbox/elicitation state.
    let tasks = extract_all_open_tasks(
        profile_id,
        profile_name,
        runtime_id,
        generation,
        state_json,
        &inbox,
        &elicitations,
    );

    let mobile_export_status = match node_export_json {
        Some(v) if v.is_object() => {
            let enabled = v.get("enabled").and_then(|x| x.as_bool()).unwrap_or(false);
            let connected = v.get("connected").and_then(|x| x.as_bool()).unwrap_or(false);
            let node_id = v
                .get("nodeId")
                .and_then(|x| x.as_str())
                .map(ToString::to_string);
            let hub_url = v
                .get("hubUrl")
                .and_then(|x| x.as_str())
                .map(ToString::to_string);
            let error = v
                .get("error")
                .and_then(|x| x.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(ToString::to_string);
            let state = if !enabled {
                "disabled"
            } else if connected {
                "connected"
            } else {
                "disconnected"
            };
            MobileExportStatus {
                state: state.to_string(),
                enabled,
                connected,
                node_id,
                hub_url,
                error,
            }
        }
        _ => MobileExportStatus {
            state: "unsupported".to_string(),
            ..Default::default()
        },
    };

    (projects, inbox, tasks, elicitations, mobile_export_status)
}

fn extract_all_open_tasks(
    profile_id: &str,
    profile_name: &str,
    runtime_id: &str,
    generation: u64,
    state_json: &Value,
    inbox: &WorkspaceInboxSnapshot,
    elicitations: &[WorkspaceElicitationItem],
) -> Vec<WorkspaceInboxTaskItem> {
    let mut inbox_by_key: HashMap<(String, String, String), &WorkspaceInboxTaskItem> =
        HashMap::new();
    for item in &inbox.all_active {
        let key = (
            item.runtime_id.clone(),
            item.project_id.clone(),
            item.task_id.clone(),
        );
        inbox_by_key.entry(key).or_insert(item);
    }

    let mut running_keys: HashSet<(String, String)> = HashSet::new();
    if let Some(runs) = state_json.get("activeRuns").and_then(|v| v.as_array()) {
        for r in runs {
            if let Some(nid) = r.get("nodeId").and_then(|v| v.as_str()) {
                if !nid.is_empty() && nid != "local" {
                    continue;
                }
            }
            if r.get("status").and_then(|v| v.as_str()) == Some("running") {
                if let Some(tid) = r.get("taskId").and_then(|v| v.as_str()) {
                    let pid = r.get("projectId").and_then(|v| v.as_str()).unwrap_or("");
                    if pid.contains("::") {
                        continue;
                    }
                    running_keys.insert((pid.to_string(), tid.to_string()));
                }
            }
        }
    }

    let mut elicit_counts: HashMap<(String, String), u64> = HashMap::new();
    for e in elicitations {
        if let Some(tid) = e.task_id.as_deref().filter(|s| !s.is_empty()) {
            let pid = e.project_id.as_deref().unwrap_or("");
            *elicit_counts
                .entry((pid.to_string(), tid.to_string()))
                .or_insert(0) += 1;
        }
    }

    let mut tasks = Vec::new();
    let mut seen: HashSet<(String, String, String)> = HashSet::new();

    let mut ingest = |project_id: &str, project_name: &str, is_general: bool, raw_tasks: &[Value]| {
        for task in raw_tasks {
            if task.get("status").and_then(|v| v.as_str()).unwrap_or("open") != "open" {
                continue;
            }
            let Some(task_id) = task
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let key = (
                runtime_id.to_string(),
                project_id.to_string(),
                task_id.to_string(),
            );
            if !seen.insert(key.clone()) {
                continue;
            }

            let inbox_overlay = inbox_by_key.get(&key).copied();
            let base_status = task
                .get("derivedStatus")
                .and_then(|v| v.as_str())
                .unwrap_or("idle");
            let base_running = task
                .get("isRunning")
                .and_then(|v| v.as_bool())
                .unwrap_or(base_status == "running");
            let base_waiting = task
                .get("waitingElicitationCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let live_elicits = elicit_counts
                .get(&(project_id.to_string(), task_id.to_string()))
                .copied()
                .unwrap_or(0)
                + if !project_id.is_empty() {
                    elicit_counts
                        .get(&(String::new(), task_id.to_string()))
                        .copied()
                        .unwrap_or(0)
                } else {
                    0
                };

            let waiting_elicitation_count = base_waiting
                .max(live_elicits)
                .max(inbox_overlay.map(|i| i.waiting_elicitation_count).unwrap_or(0));

            let is_running = base_running
                || running_keys.contains(&(project_id.to_string(), task_id.to_string()))
                || running_keys.contains(&(String::new(), task_id.to_string()))
                || inbox_overlay.is_some_and(|i| i.is_running);

            let attention_reason = inbox_overlay
                .and_then(|i| i.attention_reason.clone())
                .or_else(|| {
                    task.get("attentionReason")
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string)
                });

            let effective_status = if waiting_elicitation_count > 0
                || base_status == "needs_attention"
                || inbox_overlay.is_some_and(|i| i.derived_status == "needs_attention")
            {
                "needs_attention"
            } else if let Some(ov) = inbox_overlay.filter(|i| is_attention_status(&i.derived_status))
            {
                ov.derived_status.as_str()
            } else if is_attention_status(base_status) {
                base_status
            } else if is_running {
                "running"
            } else {
                inbox_overlay
                    .map(|i| i.derived_status.as_str())
                    .unwrap_or(base_status)
            };

            let updated_at = task
                .get("updatedAt")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                .max(inbox_overlay.map(|i| i.updated_at).unwrap_or(0));

            tasks.push(WorkspaceInboxTaskItem {
                profile_id: profile_id.to_string(),
                runtime_id: runtime_id.to_string(),
                profile_name: profile_name.to_string(),
                generation,
                project_id: project_id.to_string(),
                project_name: project_name.to_string(),
                is_general,
                task_id: task_id.to_string(),
                title: task
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or(task_id)
                    .to_string(),
                derived_status: effective_status.to_string(),
                is_running,
                updated_at,
                attention_reason,
                waiting_elicitation_count,
                task: task.clone(),
                source_order: 0,
            });
        }
    };

    if let Some(gw) = state_json.get("generalWorkspace").filter(|v| v.is_object()) {
        if let Some(raw_tasks) = gw.get("openTasks").and_then(|v| v.as_array()) {
            let id = gw
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("__general__");
            let name = gw
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("通用对话");
            ingest(id, name, true, raw_tasks);
        }
    }

    if let Some(projects) = state_json.get("projects").and_then(|v| v.as_array()) {
        for p in projects {
            if let Some(nid) = p.get("nodeId").and_then(|v| v.as_str()) {
                if !nid.is_empty() && nid != "local" {
                    continue;
                }
            }
            let Some(id) = p.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            if id.contains("::") {
                continue;
            }
            let name = p.get("name").and_then(|v| v.as_str()).unwrap_or(id);
            let is_general = id == "__general__";
            if let Some(raw_tasks) = p.get("openTasks").and_then(|v| v.as_array()) {
                ingest(id, name, is_general, raw_tasks);
            }
        }
    }

    // Backfill any active inbox tasks that might not have appeared under `openTasks`.
    for item in &inbox.all_active {
        let key = (
            item.runtime_id.clone(),
            item.project_id.clone(),
            item.task_id.clone(),
        );
        if seen.insert(key) {
            let mut cloned = item.clone();
            let live_elicits = elicit_counts
                .get(&(cloned.project_id.clone(), cloned.task_id.clone()))
                .copied()
                .unwrap_or(0);
            if live_elicits > cloned.waiting_elicitation_count {
                cloned.waiting_elicitation_count = live_elicits;
                cloned.derived_status = "needs_attention".to_string();
            }
            if running_keys.contains(&(cloned.project_id.clone(), cloned.task_id.clone())) {
                cloned.is_running = true;
            }
            tasks.push(cloned);
        }
    }

    tasks.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.runtime_id.cmp(&b.runtime_id))
            .then_with(|| a.project_id.cmp(&b.project_id))
            .then_with(|| a.task_id.cmp(&b.task_id))
    });
    for (i, item) in tasks.iter_mut().enumerate() {
        item.source_order = i;
    }

    tasks
}

fn parse_backend_inbox_entry(
    profile_id: &str,
    profile_name: &str,
    runtime_id: &str,
    generation: u64,
    item: &Value,
    source_order: usize,
) -> Option<WorkspaceInboxTaskItem> {
    let project_id = item.get("projectId").and_then(|v| v.as_str())?.to_string();
    if project_id.contains("::") {
        return None;
    }
    let project_name = item
        .get("projectName")
        .and_then(|v| v.as_str())
        .unwrap_or(&project_id)
        .to_string();
    let is_general = item
        .get("isGeneral")
        .and_then(|v| v.as_bool())
        .unwrap_or(project_id == "__general__");
    let task = item.get("task").cloned().unwrap_or(Value::Null);
    let task_id = task
        .get("id")
        .and_then(|v| v.as_str())
        .or_else(|| item.get("taskId").and_then(|v| v.as_str()))?
        .to_string();
    let title = task
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or(&task_id)
        .to_string();
    let derived_status = item
        .get("derivedStatus")
        .and_then(|v| v.as_str())
        .or_else(|| task.get("derivedStatus").and_then(|v| v.as_str()))
        .unwrap_or("idle")
        .to_string();
    let is_running = item
        .get("isRunning")
        .and_then(|v| v.as_bool())
        .or_else(|| task.get("isRunning").and_then(|v| v.as_bool()))
        .unwrap_or(derived_status == "running");
    let updated_at = task.get("updatedAt").and_then(|v| v.as_u64()).unwrap_or(0);
    let attention_reason = item
        .get("attentionReason")
        .or_else(|| task.get("attentionReason"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let waiting_elicitation_count = item
        .get("waitingElicitationCount")
        .or_else(|| task.get("waitingElicitationCount"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    Some(WorkspaceInboxTaskItem {
        profile_id: profile_id.to_string(),
        runtime_id: runtime_id.to_string(),
        profile_name: profile_name.to_string(),
        generation,
        project_id,
        project_name,
        is_general,
        task_id,
        title,
        derived_status,
        is_running,
        updated_at,
        attention_reason,
        waiting_elicitation_count,
        task,
        source_order,
    })
}

fn parse_backend_inbox(
    profile_id: &str,
    profile_name: &str,
    runtime_id: &str,
    generation: u64,
    inbox_obj: &Value,
) -> WorkspaceInboxSnapshot {
    let mut attention = Vec::new();
    if let Some(arr) = inbox_obj.get("attention").and_then(|v| v.as_array()) {
        for (idx, item) in arr.iter().enumerate() {
            if let Some(parsed) =
                parse_backend_inbox_entry(profile_id, profile_name, runtime_id, generation, item, idx)
            {
                attention.push(parsed);
            }
        }
    }
    let mut running = Vec::new();
    if let Some(arr) = inbox_obj.get("running").and_then(|v| v.as_array()) {
        for (idx, item) in arr.iter().enumerate() {
            if let Some(parsed) =
                parse_backend_inbox_entry(profile_id, profile_name, runtime_id, generation, item, idx)
            {
                running.push(parsed);
            }
        }
    }
    let attention_count = attention.len();
    let running_count = running.len();
    let mut all_active = Vec::with_capacity(attention_count + running_count);
    all_active.extend(attention.iter().cloned());
    all_active.extend(running.iter().cloned());
    WorkspaceInboxSnapshot {
        attention,
        running,
        all_active,
        attention_count,
        running_count,
    }
}

fn derive_fallback_inbox(
    profile_id: &str,
    profile_name: &str,
    runtime_id: &str,
    generation: u64,
    state_json: &Value,
    elicitations: &[WorkspaceElicitationItem],
) -> WorkspaceInboxSnapshot {
    let mut running_keys: HashSet<String> = HashSet::new();
    let mut waiting_keys: HashSet<String> = HashSet::new();
    if let Some(runs) = state_json.get("activeRuns").and_then(|v| v.as_array()) {
        for r in runs {
            if r.get("status").and_then(|v| v.as_str()) == Some("running") {
                if let Some(tid) = r.get("taskId").and_then(|v| v.as_str()) {
                    let pid = r.get("projectId").and_then(|v| v.as_str()).unwrap_or("");
                    running_keys.insert(format!("{pid}::{tid}"));
                }
            }
        }
    }
    for e in elicitations {
        if let Some(tid) = e.task_id.as_deref() {
            let pid = e.project_id.as_deref().unwrap_or("");
            waiting_keys.insert(format!("{pid}::{tid}"));
        }
    }

    let mut attention = Vec::new();
    let mut running = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut ingest_tasks = |project_id: &str, project_name: &str, is_general: bool, tasks: &[Value]| {
        for task in tasks {
            if task.get("status").and_then(|v| v.as_str()).unwrap_or("open") != "open" {
                continue;
            }
            let Some(task_id) = task.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let dedup = format!("{project_id}::{task_id}");
            if !seen.insert(dedup.clone()) {
                continue;
            }
            let base_status = task
                .get("derivedStatus")
                .and_then(|v| v.as_str())
                .unwrap_or("idle");
            let waiting_cnt = task
                .get("waitingElicitationCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let has_waiting =
                waiting_keys.contains(&dedup) || waiting_cnt > 0 || base_status == "needs_attention";
            let has_run = running_keys.contains(&dedup)
                || task.get("isRunning").and_then(|v| v.as_bool()).unwrap_or(false)
                || base_status == "running";

            let effective = if has_waiting {
                "needs_attention"
            } else if is_attention_status(base_status) {
                base_status
            } else if has_run {
                "running"
            } else {
                base_status
            };

            let entry = WorkspaceInboxTaskItem {
                profile_id: profile_id.to_string(),
                runtime_id: runtime_id.to_string(),
                profile_name: profile_name.to_string(),
                generation,
                project_id: project_id.to_string(),
                project_name: project_name.to_string(),
                is_general,
                task_id: task_id.to_string(),
                title: task
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or(task_id)
                    .to_string(),
                derived_status: effective.to_string(),
                is_running: has_run,
                updated_at: task.get("updatedAt").and_then(|v| v.as_u64()).unwrap_or(0),
                attention_reason: task
                    .get("attentionReason")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                waiting_elicitation_count: waiting_cnt,
                task: task.clone(),
                source_order: 0,
            };

            if is_attention_status(effective) {
                attention.push(entry);
            } else if has_run {
                running.push(entry);
            }
        }
    };

    if let Some(gw) = state_json.get("generalWorkspace").filter(|v| v.is_object()) {
        if let Some(tasks) = gw.get("openTasks").and_then(|v| v.as_array()) {
            let id = gw.get("id").and_then(|v| v.as_str()).unwrap_or("__general__");
            let name = gw.get("name").and_then(|v| v.as_str()).unwrap_or("通用对话");
            ingest_tasks(id, name, true, tasks);
        }
    }
    if let Some(projects) = state_json.get("projects").and_then(|v| v.as_array()) {
        for p in projects {
            if let Some(nid) = p.get("nodeId").and_then(|v| v.as_str()) {
                if !nid.is_empty() && nid != "local" {
                    continue;
                }
            }
            let Some(id) = p.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            if id.contains("::") {
                continue;
            }
            let name = p.get("name").and_then(|v| v.as_str()).unwrap_or(id);
            if let Some(tasks) = p.get("openTasks").and_then(|v| v.as_array()) {
                ingest_tasks(id, name, false, tasks);
            }
        }
    }

    attention.sort_by(|a, b| {
        attention_priority(&a.derived_status)
            .cmp(&attention_priority(&b.derived_status))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.project_id.cmp(&b.project_id))
            .then_with(|| a.task_id.cmp(&b.task_id))
    });
    for (i, item) in attention.iter_mut().enumerate() {
        item.source_order = i;
    }

    running.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.project_id.cmp(&b.project_id))
            .then_with(|| a.task_id.cmp(&b.task_id))
    });
    for (i, item) in running.iter_mut().enumerate() {
        item.source_order = i;
    }

    let attention_count = attention.len();
    let running_count = running.len();
    let mut all_active = Vec::with_capacity(attention_count + running_count);
    all_active.extend(attention.iter().cloned());
    all_active.extend(running.iter().cloned());
    WorkspaceInboxSnapshot {
        attention,
        running,
        all_active,
        attention_count,
        running_count,
    }
}

/// Thread-safe registry of all per-profile runtime connections, generations, snapshots, and watcher handles.
#[derive(Default)]
pub struct ConnectionRegistry {
    entries: Mutex<HashMap<String, ProfileConnectionEntry>>,
}

impl ConnectionRegistry {
    /// Starts a new generation for `profile_id`, stopping any previous watcher for that profile.
    /// Returns `(new_generation, stop_rx, refresh_rx)`.
    pub fn begin_profile_watcher(
        &self,
        profile_id: &str,
        bound_runtime_id: Option<String>,
    ) -> (u64, watch::Receiver<bool>, mpsc::UnboundedReceiver<()>) {
        let mut map = self.entries.lock().unwrap();
        let entry = map
            .entry(profile_id.to_string())
            .or_insert_with(|| ProfileConnectionEntry::new(bound_runtime_id.clone()));
        if let Some(prev_stop) = entry.watcher_stop_tx.take() {
            let _ = prev_stop.send(true);
        }
        entry.generation = entry.generation.saturating_add(1).max(1);
        entry.runtime_id = bound_runtime_id;
        entry.observed_runtime_id = None;
        entry.status = ConnectionStatus::Connecting;
        entry.error = None;

        let (stop_tx, stop_rx) = watch::channel(false);
        let (refresh_tx, refresh_rx) = mpsc::unbounded_channel();
        entry.watcher_stop_tx = Some(stop_tx);
        entry.refresh_tx = Some(refresh_tx);
        (entry.generation, stop_rx, refresh_rx)
    }

    /// Stops ONLY `profile_id`'s watcher and advances its generation so any in-flight tasks drop their results.
    pub fn stop_profile_watcher(&self, profile_id: &str, reset_to_idle: bool) -> u64 {
        let mut map = self.entries.lock().unwrap();
        let entry = map
            .entry(profile_id.to_string())
            .or_insert_with(|| ProfileConnectionEntry::new(None));
        if let Some(stop_tx) = entry.watcher_stop_tx.take() {
            let _ = stop_tx.send(true);
        }
        entry.refresh_tx = None;
        entry.generation = entry.generation.saturating_add(1).max(1);
        if reset_to_idle {
            entry.degrade_to_stale_offline(ConnectionStatus::Idle, None);
            entry.projects.clear();
            entry.observed_runtime_id = None;
            entry.effective_url = None;
        }
        entry.generation
    }

    /// Removes a deleted profile completely and signals its watcher to stop.
    pub fn remove_profile(&self, profile_id: &str) -> u64 {
        let mut map = self.entries.lock().unwrap();
        if let Some(mut removed) = map.remove(profile_id) {
            if let Some(stop_tx) = removed.watcher_stop_tx.take() {
                let _ = stop_tx.send(true);
            }
            removed.generation.saturating_add(1)
        } else {
            1
        }
    }

    /// Stops all watchers cleanly on application exit.
    pub fn stop_all_watchers(&self) {
        let mut map = self.entries.lock().unwrap();
        for entry in map.values_mut() {
            if let Some(stop_tx) = entry.watcher_stop_tx.take() {
                let _ = stop_tx.send(true);
            }
            entry.refresh_tx = None;
            entry.generation = entry.generation.saturating_add(1);
        }
    }

    /// Signals a profile's active watcher to immediately run a coalesced refresh / reconnect attempt.
    pub fn trigger_refresh(&self, profile_id: &str) -> bool {
        let map = self.entries.lock().unwrap();
        if let Some(entry) = map.get(profile_id) {
            if let Some(tx) = &entry.refresh_tx {
                return tx.send(()).is_ok();
            }
        }
        false
    }

    /// Signals all joined watchers to refresh concurrently.
    pub fn trigger_refresh_all(&self) {
        let map = self.entries.lock().unwrap();
        for entry in map.values() {
            if let Some(tx) = &entry.refresh_tx {
                let _ = tx.send(());
            }
        }
    }

    pub fn current_generation(&self, profile_id: &str) -> u64 {
        let map = self.entries.lock().unwrap();
        map.get(profile_id).map(|e| e.generation).unwrap_or(0)
    }

    pub fn get_meta(&self, profile_id: &str) -> Option<ConnectionRuntimeMeta> {
        let map = self.entries.lock().unwrap();
        map.get(profile_id).map(|e| ConnectionRuntimeMeta {
            status: e.status,
            runtime_id: e.runtime_id.clone(),
            observed_runtime_id: e.observed_runtime_id.clone(),
            generation: e.generation,
            last_seen_at: e.last_seen_at,
            error: e.error.clone(),
            effective_url: e.effective_url.clone(),
            has_active_watcher: e.watcher_stop_tx.is_some(),
        })
    }

    /// Applies an online snapshot ONLY if `expected_generation` still matches the entry's active generation.
    /// Returns `false` and silently drops the result if stale!
    pub fn apply_online_snapshot(
        &self,
        profile_id: &str,
        expected_generation: u64,
        update: SourceOnlineUpdate,
    ) -> bool {
        let mut map = self.entries.lock().unwrap();
        let Some(entry) = map.get_mut(profile_id) else {
            return false;
        };
        if entry.generation != expected_generation {
            return false;
        }
        entry.runtime_id = Some(update.runtime_id);
        entry.observed_runtime_id = None;
        entry.status = ConnectionStatus::Online;
        entry.last_seen_at = Some(update.seen_at);
        entry.error = None;
        entry.hub_version = update.hub_version.clone();
        entry.capabilities = update.capabilities;
        entry.effective_url = Some(update.effective_url);
        entry.local_service_status = LocalServiceStatus {
            state: "running".to_string(),
            detail: None,
            version: update.hub_version,
            pid: update.pid,
        };
        entry.mobile_export_status = update.mobile_export_status;
        entry.keepalive_status = update.keepalive_status;
        entry.projects = update.projects;
        entry.inbox = update.inbox;
        entry.tasks = update.tasks;
        entry.elicitations = update.elicitations;
        entry.node_runtime_aliases = update.node_runtime_aliases;
        true
    }

    /// Marks a profile offline/auth_required/upgrade_required/connecting, dropping stale generations.
    /// Offline keeps last-seen project names marked `stale: true, online: false` while clearing live counts/inbox/elicitations.
    pub fn mark_status(
        &self,
        profile_id: &str,
        expected_generation: u64,
        status: ConnectionStatus,
        error: Option<String>,
        hub_version: Option<String>,
        capabilities: Option<Vec<String>>,
        keepalive_status: Option<WslKeepaliveStatus>,
    ) -> bool {
        let mut map = self.entries.lock().unwrap();
        let entry = if expected_generation == 0 {
            map.entry(profile_id.to_string())
                .or_insert_with(|| ProfileConnectionEntry::new(None))
        } else {
            let Some(e) = map.get_mut(profile_id) else {
                return false;
            };
            e
        };
        if entry.generation != expected_generation {
            return false;
        }
        if let Some(v) = hub_version {
            entry.hub_version = Some(v.clone());
            entry.local_service_status.version = Some(v);
        }
        if let Some(caps) = capabilities {
            entry.capabilities = caps;
        }
        if let Some(ka) = keepalive_status {
            entry.keepalive_status = ka;
        }
        if status == ConnectionStatus::Connecting {
            entry.status = ConnectionStatus::Connecting;
            entry.error = error;
            return true;
        }
        if status == ConnectionStatus::UpgradeRequired {
            entry.local_service_status.state = "running".to_string();
            entry.local_service_status.detail =
                Some("旧版服务缺少 scope-local 能力，请升级".to_string());
        } else if status == ConnectionStatus::AuthRequired {
            entry.local_service_status.state = "running".to_string();
            entry.local_service_status.detail = error.clone();
        }
        entry.degrade_to_stale_offline(status, error);
        true
    }

    /// Marks a profile `IdentityMismatch`, recording both expected and observed `runtimeId`,
    /// clearing live inbox/elicitations and blocking all workspace operations until explicit rebind.
    pub fn mark_identity_mismatch(
        &self,
        profile_id: &str,
        expected_generation: u64,
        observed_runtime_id: Option<String>,
        error: String,
    ) -> bool {
        let mut map = self.entries.lock().unwrap();
        let entry = if expected_generation == 0 {
            map.entry(profile_id.to_string())
                .or_insert_with(|| ProfileConnectionEntry::new(None))
        } else {
            let Some(e) = map.get_mut(profile_id) else {
                return false;
            };
            e
        };
        if entry.generation != expected_generation {
            return false;
        }
        entry.observed_runtime_id = observed_runtime_id;
        entry.degrade_to_stale_offline(ConnectionStatus::IdentityMismatch, Some(error));
        true
    }

    pub fn update_keepalive_status(&self, profile_id: &str, status: WslKeepaliveStatus) {
        let mut map = self.entries.lock().unwrap();
        let entry = map
            .entry(profile_id.to_string())
            .or_insert_with(|| ProfileConnectionEntry::new(None));
        entry.keepalive_status = status;
    }

    /// Validates that a write operation targets a currently online profile with matching
    /// `(runtimeId, generation)` and returns its resolved `(base_url, bound_runtime_id, generation)`.
    pub fn validate_write_target(
        &self,
        profile_id: &str,
        expected_runtime_id: Option<&str>,
        expected_generation: Option<u64>,
        project_id: Option<&str>,
        elicitation_key: Option<(&str, &str)>,
    ) -> Result<(String, String, u64), String> {
        let map = self.entries.lock().unwrap();
        let Some(entry) = map.get(profile_id) else {
            return Err("目标设备尚未加入工作空间或未连接".to_string());
        };
        match entry.status {
            ConnectionStatus::Online => {}
            ConnectionStatus::IdentityMismatch => {
                return Err("目标设备身份校验冲突，已阻断写入，请前往连接管理重新绑定".to_string());
            }
            ConnectionStatus::AuthRequired => {
                return Err("目标设备需要重新认证，请在连接管理更新访问密码".to_string());
            }
            ConnectionStatus::UpgradeRequired => {
                return Err("目标设备为旧版服务，请升级或以原单机模式打开".to_string());
            }
            _ => {
                return Err("目标设备当前离线或正在重连，禁止写入（已过期状态）".to_string());
            }
        }
        if let Some(exp_gen) = expected_generation {
            if entry.generation != exp_gen {
                return Err("目标设备连接代次已变更，请刷新工作空间后重试".to_string());
            }
        }
        let bound_rt = entry
            .runtime_id
            .clone()
            .ok_or_else(|| "目标设备尚未完成 runtimeId 身份绑定".to_string())?;
        if let Some(exp_rt) = expected_runtime_id.map(str::trim).filter(|s| !s.is_empty()) {
            if !bound_rt.eq_ignore_ascii_case(exp_rt) {
                return Err("目标设备 runtimeId 与请求不匹配，已阻断写入".to_string());
            }
        }
        if let Some(pid) = project_id {
            let exists = pid == "__general__"
                || entry
                    .projects
                    .iter()
                    .any(|p| p.id == pid && p.online && !p.stale);
            if !exists {
                return Err(format!("目标设备上未找到在线项目「{pid}」，请刷新后重新选择"));
            }
        }
        if let Some((run_id, elicit_id)) = elicitation_key {
            let still_pending = entry
                .elicitations
                .iter()
                .any(|e| e.run_id == run_id && e.elicitation_id == elicit_id);
            if !still_pending {
                return Err("ELICITATION_ALREADY_RESOLVED".to_string());
            }
        }
        let base_url = entry
            .effective_url
            .clone()
            .ok_or_else(|| "目标设备缺少有效连接地址".to_string())?;
        Ok((base_url, bound_rt, entry.generation))
    }

    /// Collects all known `nodeId -> runtimeId` aliases reported by online sources (for M4 legacy `wsl::demo` deeplinks).
    pub fn collect_node_runtime_aliases(&self) -> Vec<(String, String, String)> {
        let map = self.entries.lock().unwrap();
        let mut out = Vec::new();
        for (source_profile_id, entry) in map.iter() {
            if entry.status != ConnectionStatus::Online {
                continue;
            }
            for (node_id, runtime_id) in &entry.node_runtime_aliases {
                out.push((
                    source_profile_id.clone(),
                    node_id.clone(),
                    runtime_id.clone(),
                ));
            }
        }
        out
    }

    /// Builds ordered `WorkspaceSourceSnapshot`s for every joined profile (`profile.include_in_workspace == true`).
    pub fn build_joined_source_snapshots(
        &self,
        cfg: &DesktopConfig,
        bridge: &BridgeState,
    ) -> Vec<WorkspaceSourceSnapshot> {
        let map = self.entries.lock().unwrap();
        let mut sources = Vec::new();
        for profile in cfg.profiles.iter().filter(|p| p.include_in_workspace) {
            let entry = map.get(&profile.id);
            let status = entry
                .map(|e| e.status)
                .unwrap_or(ConnectionStatus::Connecting);
            let normalized_status = if status == ConnectionStatus::Idle {
                ConnectionStatus::Connecting
            } else {
                status
            };
            let runtime_id = entry
                .and_then(|e| e.runtime_id.clone())
                .or_else(|| profile.runtime_id.clone());
            let observed_runtime_id = entry.and_then(|e| e.observed_runtime_id.clone());
            let generation = entry.map(|e| e.generation).unwrap_or(0);
            let last_seen_at = entry.and_then(|e| e.last_seen_at);
            let error = entry.and_then(|e| e.error.clone());
            let hub_version = entry.and_then(|e| e.hub_version.clone());
            let capabilities = entry.map(|e| e.capabilities.clone()).unwrap_or_default();

            let local_route = bridge.route_for(&profile.id, BridgeRouteMode::Local);
            let agg_route = bridge.route_for(&profile.id, BridgeRouteMode::Aggregated);

            let local_service_status = entry
                .map(|e| e.local_service_status.clone())
                .unwrap_or_default();
            let direct_status = DirectConnectionStatus {
                state: normalized_status,
                detail: error.clone(),
                via: direct_via_label(profile).to_string(),
            };
            let mobile_export_status = entry
                .map(|e| e.mobile_export_status.clone())
                .unwrap_or_default();
            let keepalive_status = entry
                .map(|e| e.keepalive_status.clone())
                .filter(|k| k.distro.is_some() || k.supported)
                .unwrap_or_else(|| {
                    if profile.kind == HubProfileKind::LocalWsl {
                        query_wsl_keepalive_status(
                            profile.wsl_distro.as_deref(),
                            profile.wsl_keepalive_enabled,
                        )
                    } else {
                        WslKeepaliveStatus::default()
                    }
                });

            let projects = entry.map(|e| e.projects.clone()).unwrap_or_default();
            let stale = normalized_status != ConnectionStatus::Online && !projects.is_empty();
            let inbox = if normalized_status == ConnectionStatus::Online {
                entry.map(|e| e.inbox.clone()).unwrap_or_default()
            } else {
                WorkspaceInboxSnapshot::default()
            };
            let tasks = if normalized_status == ConnectionStatus::Online {
                entry.map(|e| e.tasks.clone()).unwrap_or_default()
            } else {
                Vec::new()
            };
            let elicitations = if normalized_status == ConnectionStatus::Online {
                entry.map(|e| e.elicitations.clone()).unwrap_or_default()
            } else {
                Vec::new()
            };

            sources.push(WorkspaceSourceSnapshot {
                profile_id: profile.id.clone(),
                runtime_id,
                observed_runtime_id,
                name: profile.name.clone(),
                kind: profile.kind.clone(),
                url: profile.url.clone(),
                wsl_distro: profile.wsl_distro.clone(),
                ssh_target: profile.ssh_target.clone(),
                use_ssh_tunnel: profile.use_ssh_tunnel,
                generation,
                status: normalized_status,
                stale,
                last_seen_at,
                error,
                hub_version,
                capabilities,
                bridge_url: local_route.map(|r| r.origin_url()),
                legacy_aggregated_url: agg_route.map(|r| r.origin_url()),
                api_base_url: bridge.api_base_url_for(&profile.id, BridgeRouteMode::Local),
                aggregated_api_base_url: bridge
                    .api_base_url_for(&profile.id, BridgeRouteMode::Aggregated),
                local_service_status,
                direct_status,
                mobile_export_status,
                keepalive_status,
                projects,
                inbox,
                tasks,
                elicitations,
            });
        }
        sources
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{start_local_bridge, BridgeRoutingStrategy};
    use crate::profiles::{upsert_profile_with_meta, ProfileMetadataPatch};

    fn sample_source(
        profile_id: &str,
        runtime_id: &str,
        name: &str,
        status: ConnectionStatus,
        att_items: Vec<(&str, &str, &str, u64)>,
        elicits: Vec<(&str, &str, &str, &str)>,
    ) -> WorkspaceSourceSnapshot {
        let attention: Vec<WorkspaceInboxTaskItem> = att_items
            .into_iter()
            .enumerate()
            .map(|(idx, (proj, tid, st, ts))| WorkspaceInboxTaskItem {
                profile_id: profile_id.into(),
                runtime_id: runtime_id.into(),
                profile_name: name.into(),
                generation: 1,
                project_id: proj.into(),
                project_name: proj.into(),
                is_general: proj == "__general__",
                task_id: tid.into(),
                title: format!("{name}-{tid}"),
                derived_status: st.into(),
                is_running: false,
                updated_at: ts,
                attention_reason: None,
                waiting_elicitation_count: 0,
                task: serde_json::json!({ "id": tid, "updatedAt": ts }),
                source_order: idx,
            })
            .collect();
        let elicitations: Vec<WorkspaceElicitationItem> = elicits
            .into_iter()
            .map(|(proj, tid, run_id, eid)| WorkspaceElicitationItem {
                profile_id: profile_id.into(),
                runtime_id: runtime_id.into(),
                profile_name: name.into(),
                generation: 1,
                project_id: Some(proj.into()),
                project_name: Some(proj.into()),
                task_id: Some(tid.into()),
                task_title: Some(format!("{name}-{tid}")),
                run_id: run_id.into(),
                elicitation_id: eid.into(),
                message: "Approve?".into(),
                mode: None,
                fields: vec![],
                created_at: Some(100),
                raw: serde_json::json!({}),
            })
            .collect();
        let attention_count = attention.len();
        WorkspaceSourceSnapshot {
            profile_id: profile_id.into(),
            runtime_id: Some(runtime_id.into()),
            observed_runtime_id: None,
            name: name.into(),
            kind: HubProfileKind::ManualUrl,
            url: "http://127.0.0.1:4318".into(),
            wsl_distro: None,
            ssh_target: None,
            use_ssh_tunnel: false,
            generation: 1,
            status,
            stale: false,
            last_seen_at: Some(1000),
            error: None,
            hub_version: Some("7.2.0".into()),
            capabilities: vec!["scope-local".into()],
            bridge_url: None,
            legacy_aggregated_url: None,
            api_base_url: format!("http://127.0.0.1:43180/p/{profile_id}"),
            aggregated_api_base_url: format!("http://127.0.0.1:43180/agg/{profile_id}"),
            local_service_status: LocalServiceStatus::default(),
            direct_status: DirectConnectionStatus {
                state: status,
                detail: None,
                via: "loopback".into(),
            },
            mobile_export_status: MobileExportStatus::default(),
            keepalive_status: WslKeepaliveStatus::default(),
            projects: vec![],
            tasks: attention.clone(),
            inbox: WorkspaceInboxSnapshot {
                all_active: attention.clone(),
                attention,
                running: vec![],
                attention_count,
                running_count: 0,
            },
            elicitations,
        }
    }

    #[test]
    fn merges_same_named_tasks_across_distinct_runtimes_and_deduplicates_badge_count() {
        // WSL has demo/task-abc123 with a pending elicitation on the SAME task -> counts as 1 (merged, not 2!)
        let wsl = sample_source(
            "p-wsl",
            "11111111-1111-4111-8111-111111111111",
            "WSL",
            ConnectionStatus::Online,
            vec![("demo", "task-abc123", "needs_attention", 500)],
            vec![("demo", "task-abc123", "run-1", "elicit-1")],
        );
        // Ubuntu ALSO has demo/task-abc123 -> distinct runtimeId => second row, total badge = 2!
        let ubuntu = sample_source(
            "p-ubuntu",
            "22222222-2222-4222-8222-222222222222",
            "Ubuntu",
            ConnectionStatus::Online,
            vec![("demo", "task-abc123", "checks_failed", 600)],
            vec![],
        );
        // Offline source must NEVER contribute to merged inbox or badge count.
        let offline = sample_source(
            "p-off",
            "33333333-3333-4333-8333-333333333333",
            "Offline",
            ConnectionStatus::Offline,
            vec![("demo", "task-zzz999", "needs_attention", 999)],
            vec![("demo", "task-zzz999", "run-9", "elicit-9")],
        );

        let sources = vec![wsl, ubuntu, offline];
        let (att, _run, elicits) = merge_workspace_items(&sources);
        assert_eq!(att.len(), 2);
        // needs_attention (priority 0) sorts ahead of checks_failed (priority 1) even with older updatedAt.
        assert_eq!(att[0].profile_id, "p-wsl");
        assert_eq!(att[1].profile_id, "p-ubuntu");
        assert_eq!(elicits.len(), 1);
        // Badge count deduplicates WSL's elicitation into WSL's attention task => 2 total (1 WSL + 1 Ubuntu).
        assert_eq!(compute_deduplicated_badge_count(&sources), 2);
    }

    #[tokio::test]
    async fn drops_stale_generation_results_and_degrades_offline_projects_without_live_counts() {
        let reg = ConnectionRegistry::default();
        let (gen1, _stop1, _ref1) = reg.begin_profile_watcher(
            "p-wsl",
            Some("11111111-1111-4111-8111-111111111111".into()),
        );
        assert_eq!(gen1, 1);

        let state_json = serde_json::json!({
            "scope": "local",
            "runtimeId": "11111111-1111-4111-8111-111111111111",
            "generalWorkspace": { "id": "__general__", "name": "通用对话", "openCount": 1, "attentionCount": 0, "runningCount": 0 },
            "projects": [
                { "id": "demo", "name": "Demo", "root": "/home/me/demo", "nodeId": "local", "openCount": 2, "attentionCount": 1, "runningCount": 1 },
                { "id": "wsl::leak", "name": "Leaked Remote", "root": "/x", "nodeId": "wsl", "openCount": 9, "attentionCount": 9, "runningCount": 9 }
            ],
            "inbox": {
                "attention": [{
                    "projectId": "demo",
                    "projectName": "Demo",
                    "isGeneral": false,
                    "derivedStatus": "needs_attention",
                    "isRunning": false,
                    "task": { "id": "task-abc123", "title": "Fix bug", "updatedAt": 1000, "status": "open" }
                }],
                "running": []
            }
        });
        let (projects, inbox, tasks, elicits, mobile) = parse_source_snapshot_payload(
            "p-wsl",
            "WSL",
            "11111111-1111-4111-8111-111111111111",
            gen1,
            &state_json,
            None,
            Some(&serde_json::json!({ "enabled": true, "connected": true, "nodeId": "wsl", "hubUrl": "http://127.0.0.1:14318" })),
        );
        // Remote-scoped `wsl::leak` was defensively stripped; only `__general__` + `demo` remain.
        assert_eq!(projects.len(), 2);
        assert_eq!(tasks.len(), 1);
        assert_eq!(mobile.state, "connected");

        assert!(reg.apply_online_snapshot(
            "p-wsl",
            gen1,
            SourceOnlineUpdate {
                runtime_id: "11111111-1111-4111-8111-111111111111".into(),
                effective_url: "http://127.0.0.1:4318".into(),
                hub_version: Some("7.2.0".into()),
                capabilities: vec!["scope-local".into()],
                pid: Some(42),
                projects,
                inbox,
                tasks,
                elicitations: elicits,
                mobile_export_status: mobile,
                keepalive_status: WslKeepaliveStatus::default(),
                node_runtime_aliases: HashMap::new(),
                seen_at: 2000,
            },
        ));

        // Write target validation succeeds while online with matching runtimeId + generation.
        assert!(reg
            .validate_write_target(
                "p-wsl",
                Some("11111111-1111-4111-8111-111111111111"),
                Some(gen1),
                Some("demo"),
                None,
            )
            .is_ok());

        // Mismatched runtimeId or generation is rejected!
        assert!(reg
            .validate_write_target(
                "p-wsl",
                Some("99999999-9999-4999-8999-999999999999"),
                Some(gen1),
                Some("demo"),
                None,
            )
            .is_err());
        assert!(reg
            .validate_write_target("p-wsl", None, Some(gen1 + 1), Some("demo"), None)
            .is_err());

        // Mark offline -> retains project names marked stale with zero live counts/inbox, rejects writes!
        assert!(reg.mark_status(
            "p-wsl",
            gen1,
            ConnectionStatus::Offline,
            Some("network down".into()),
            None,
            None,
            None,
        ));
        assert!(reg
            .validate_write_target("p-wsl", None, None, Some("demo"), None)
            .is_err());

        let mut cfg = DesktopConfig::default();
        upsert_profile_with_meta(
            &mut cfg,
            Some("p-wsl".into()),
            "WSL".into(),
            "http://127.0.0.1:4318".into(),
            true,
            ProfileMetadataPatch {
                include_in_workspace: Some(true),
                runtime_id: Some(Some("11111111-1111-4111-8111-111111111111".into())),
                ..Default::default()
            },
        )
        .unwrap();
        let bridge = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let snaps = reg.build_joined_source_snapshots(&cfg, &bridge.state);
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].status, ConnectionStatus::Offline);
        assert!(snaps[0].stale);
        assert_eq!(snaps[0].projects.len(), 2);
        assert!(snaps[0].projects.iter().all(|p| p.stale && !p.online && p.running_count == 0 && p.attention_count == 0));
        assert!(snaps[0].inbox.attention.is_empty());
        assert!(snaps[0].tasks.is_empty());
        assert_eq!(snaps[0].last_seen_at, Some(2000));

        // Advancing generation drops late writes from gen1!
        let (gen2, _stop2, _ref2) = reg.begin_profile_watcher(
            "p-wsl",
            Some("11111111-1111-4111-8111-111111111111".into()),
        );
        assert_eq!(gen2, 2);
        assert!(!reg.mark_status(
            "p-wsl",
            gen1,
            ConnectionStatus::Online,
            None,
            None,
            None,
            None,
        ));
    }

    #[test]
    fn extracts_all_open_tasks_with_live_overlay_and_merges_online_non_stale_sources() {
        let rt_wsl = "11111111-1111-4111-8111-111111111111";
        let rt_mac = "22222222-2222-4222-8222-222222222222";

        let wsl_state = serde_json::json!({
            "scope": "local",
            "runtimeId": rt_wsl,
            "generalWorkspace": {
                "id": "__general__",
                "name": "通用对话",
                "openCount": 2,
                "openTasks": [
                    { "id": "task-gen-idle", "title": "General chat", "status": "open", "derivedStatus": "idle", "updatedAt": 1500 },
                    { "id": "task-gen-closed", "title": "Closed chat", "status": "closed", "derivedStatus": "closed", "updatedAt": 9999 }
                ]
            },
            "projects": [
                {
                    "id": "demo",
                    "name": "Demo",
                    "root": "/home/me/demo",
                    "nodeId": "local",
                    "openCount": 3,
                    "openTasks": [
                        { "id": "task-idle", "title": "Ordinary open task", "status": "open", "derivedStatus": "idle", "updatedAt": 1200 },
                        { "id": "task-idle", "title": "Duplicate task id", "status": "open", "derivedStatus": "idle", "updatedAt": 1100 },
                        { "id": "task-overlay", "title": "Needs live overlay", "status": "open", "derivedStatus": "idle", "isRunning": false, "updatedAt": 1300 }
                    ]
                },
                {
                    "id": "remote::leak",
                    "name": "Remote Leak",
                    "root": "/leak",
                    "nodeId": "remote-1",
                    "openTasks": [
                        { "id": "task-leak", "title": "Should not appear", "status": "open", "derivedStatus": "idle", "updatedAt": 5000 }
                    ]
                }
            ],
            "inbox": {
                "attention": [{
                    "projectId": "demo",
                    "projectName": "Demo",
                    "isGeneral": false,
                    "derivedStatus": "needs_attention",
                    "isRunning": true,
                    "task": {
                        "id": "task-overlay",
                        "title": "Needs live overlay",
                        "status": "open",
                        "derivedStatus": "needs_attention",
                        "isRunning": true,
                        "attentionReason": "等待用户输入",
                        "waitingElicitationCount": 1,
                        "updatedAt": 1400
                    }
                }],
                "running": []
            }
        });
        let wsl_attention = serde_json::json!({
            "elicitations": [
                {
                    "projectId": "demo",
                    "projectName": "Demo",
                    "taskId": "task-overlay",
                    "runId": "run-1",
                    "elicitationId": "elicit-1",
                    "message": "Confirm?"
                },
                {
                    "projectId": "demo",
                    "projectName": "Demo",
                    "taskId": "task-overlay",
                    "runId": "run-1",
                    "elicitationId": "elicit-2",
                    "message": "Confirm again?"
                }
            ]
        });

        let (_projects, wsl_inbox, wsl_tasks, wsl_elicits, _) = parse_source_snapshot_payload(
            "p-wsl",
            "WSL",
            rt_wsl,
            1,
            &wsl_state,
            Some(&wsl_attention),
            None,
        );
        // Should contain: general idle, demo idle (deduped), demo overlay — excluding closed & remote leak.
        assert_eq!(wsl_tasks.len(), 3);
        let gen_item = wsl_tasks
            .iter()
            .find(|t| t.task_id == "task-gen-idle")
            .unwrap();
        assert!(gen_item.is_general);
        assert_eq!(gen_item.project_id, "__general__");
        assert_eq!(gen_item.derived_status, "idle");

        let overlay_item = wsl_tasks
            .iter()
            .find(|t| t.task_id == "task-overlay")
            .unwrap();
        assert!(!overlay_item.is_general);
        assert_eq!(overlay_item.derived_status, "needs_attention");
        assert!(overlay_item.is_running);
        assert_eq!(overlay_item.attention_reason.as_deref(), Some("等待用户输入"));
        assert_eq!(overlay_item.waiting_elicitation_count, 2);
        assert_eq!(overlay_item.updated_at, 1400);

        let mut src_wsl = sample_source("p-wsl", rt_wsl, "WSL", ConnectionStatus::Online, vec![], vec![]);
        src_wsl.inbox = wsl_inbox;
        src_wsl.tasks = wsl_tasks;
        src_wsl.elicitations = wsl_elicits;

        // Second online device with same updatedAt as WSL's `task-gen-idle` (1500) to verify deterministic tie-break.
        let mut src_mac = sample_source("p-mac", rt_mac, "Mac", ConnectionStatus::Online, vec![], vec![]);
        src_mac.tasks = vec![
            WorkspaceInboxTaskItem {
                profile_id: "p-mac".into(),
                runtime_id: rt_mac.into(),
                profile_name: "Mac".into(),
                generation: 1,
                project_id: "__general__".into(),
                project_name: "通用对话".into(),
                is_general: true,
                task_id: "task-mac-tie".into(),
                title: "Mac tie".into(),
                derived_status: "idle".into(),
                is_running: false,
                updated_at: 1500,
                attention_reason: None,
                waiting_elicitation_count: 0,
                task: serde_json::json!({ "id": "task-mac-tie", "updatedAt": 1500 }),
                source_order: 0,
            },
            WorkspaceInboxTaskItem {
                profile_id: "p-mac".into(),
                runtime_id: rt_mac.into(),
                profile_name: "Mac".into(),
                generation: 1,
                project_id: "app".into(),
                project_name: "App".into(),
                is_general: false,
                task_id: "task-mac-newest".into(),
                title: "Mac newest".into(),
                derived_status: "idle".into(),
                is_running: false,
                updated_at: 2000,
                attention_reason: None,
                waiting_elicitation_count: 0,
                task: serde_json::json!({ "id": "task-mac-newest", "updatedAt": 2000 }),
                source_order: 1,
            },
        ];

        // Offline and stale sources must NEVER appear in `merged_tasks`.
        let mut src_offline = sample_source(
            "p-off",
            "33333333-3333-4333-8333-333333333333",
            "Off",
            ConnectionStatus::Offline,
            vec![("demo", "task-off", "idle", 9999)],
            vec![],
        );
        src_offline.stale = true;

        let mut src_stale_online = sample_source(
            "p-stale",
            "44444444-4444-4444-8444-444444444444",
            "Stale",
            ConnectionStatus::Online,
            vec![("demo", "task-stale", "idle", 9999)],
            vec![],
        );
        src_stale_online.stale = true;

        let merged = merge_workspace_tasks(&[src_mac, src_wsl, src_offline, src_stale_online]);
        let ids: Vec<(&str, &str)> = merged
            .iter()
            .map(|t| (t.profile_id.as_str(), t.task_id.as_str()))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("p-mac", "task-mac-newest"),
                ("p-wsl", "task-gen-idle"),
                ("p-mac", "task-mac-tie"),
                ("p-wsl", "task-overlay"),
                ("p-wsl", "task-idle"),
            ]
        );
    }
}
