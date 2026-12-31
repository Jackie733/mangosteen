//! 60Hz streaming event coalescer and client state reducer.
//!
//! Mirrors `src/web/stores/streamStore.ts` with exact timestamp/sequence monotonicity guards,
//! per-task isolation, tracked reply boundaries (via `mgs_protocol::reply_segments`),
//! settled-run bridging, and a 60Hz (`16ms`) coalescing frame buffer for smooth GPUI & iOS rendering.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_protocol::reply_segments::is_brief_pre_tool_commentary;
use mgs_protocol::runs::{
    AssistantMessagePhase, PendingElicitationItem, RunTerminalStatus, RunTraceEvent,
    RunTraceEventPayload, RunWorkerMode,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};

use crate::events::{ClientEvent, SharedEventSink};

pub const SETTLED_RUN_TTL_MS: i64 = 30_000;
pub const MAX_RETAINED_COMPLETED_TRACES: usize = 8;
pub const MAX_STREAM_TRACE_EVENTS: usize = 2000;
pub const MAX_STREAM_LOG_LINES: usize = 2000;
/// 60Hz coalescing frame interval (~16ms).
pub const DEFAULT_COALESCE_INTERVAL: Duration = Duration::from_millis(16);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn pipeline_phase_key(project_id: Option<&str>, task_id: &str) -> String {
    format!("{}::{task_id}", project_id.unwrap_or("__local__"))
}

pub fn stream_task_key(project_id: Option<&str>, task_id: &str) -> String {
    pipeline_phase_key(project_id, task_id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunExecutionPhase {
    Spawning,
    Initializing,
    ResumingSession,
    AwaitingFirstToken,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunPhaseInfo {
    pub phase: RunExecutionPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_mode: Option<RunWorkerMode>,
    pub at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeltaKind {
    Thinking,
    Text,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TrackedReplyBoundary {
    #[serde(rename = "assistant.message", rename_all = "camelCase")]
    AssistantMessage {
        seq: u64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        phase: Option<AssistantMessagePhase>,
    },
    #[serde(rename = "tool.start", rename_all = "camelCase")]
    ToolStart {
        seq: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pre_tool_text: Option<String>,
    },
}

impl TrackedReplyBoundary {
    fn seq(&self) -> u64 {
        match self {
            Self::AssistantMessage { seq, .. } | Self::ToolStart { seq, .. } => *seq,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDeltaState {
    pub thinking: String,
    pub text: String,
    /// Unflushed streaming text since the latest `tool.start` or `assistant.message` trace event.
    pub segment_text: String,
    /// Substantial pre-tool delta segments retained across tool boundaries without trace truncation.
    pub retained_segments: Vec<String>,
    /// Untruncated `assistant.message` segments awaiting the next `tool.start` or run completion.
    pub pending_segments: Vec<String>,
    /// Boundary events merged across live WS trace and reload hydration, deduplicated by trace seq.
    pub tracked_boundaries: Vec<TrackedReplyBoundary>,
    /// True once `handle_run_trace` or `merge_run_traces` has tracked message/tool boundaries.
    pub has_tracked_segments: bool,
    pub needs_text_break: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveLogLine {
    pub stream: String,
    pub text: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRunInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub action: String,
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    pub status: String,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PipelinePhaseName {
    Wip,
    Checks,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelinePhaseInfo {
    pub source_run_id: String,
    pub phase: PipelinePhaseName,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndedRunInfo {
    pub run_id: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndedPhaseInfo {
    pub source_run_id: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettledRunSnapshot {
    pub run: LiveRunInfo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<LiveDeltaState>,
    pub ended_at: i64,
    /// Local client clock timestamp when `run.ended` arrived (for 30s TTL eviction).
    pub settled_local_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct SyncSnapshotInput {
    pub runs: Option<Vec<LiveRunInfo>>,
    pub elicitations: Option<Vec<PendingElicitationItem>>,
    pub snapshot_at: i64,
    /// When provided, only replaces active runs/elicitations belonging to this `project_id`.
    pub scope_project_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RunEndedInput {
    pub run_id: String,
    pub at: i64,
    pub project_id: Option<String>,
    pub task_id: Option<String>,
    pub action: Option<String>,
    pub status: Option<RunTerminalStatus>,
    pub ephemeral: bool,
}

#[derive(Debug, Clone)]
pub struct PipelinePhaseEvent {
    pub project_id: Option<String>,
    pub task_id: String,
    pub source_run_id: String,
    pub phase: Option<PipelinePhaseName>,
    pub started_at: Option<i64>,
    pub check_name: Option<String>,
    pub at: i64,
}

/// Incoming streaming / lifecycle events fed into [`StreamStateReducer`] or [`StreamCoalescer`].
#[derive(Debug, Clone)]
pub enum StreamEvent {
    SyncSnapshot(SyncSnapshotInput),
    RunStarted {
        run: LiveRunInfo,
        at: i64,
    },
    RunPhase {
        run_id: String,
        phase: RunExecutionPhase,
        worker_mode: Option<RunWorkerMode>,
        at: i64,
    },
    RunDelta {
        run_id: String,
        kind: DeltaKind,
        text: String,
        at: i64,
    },
    RunLog {
        run_id: String,
        stream: String,
        text: String,
        at: i64,
    },
    RunTrace {
        run_id: String,
        event: RunTraceEvent,
        at: i64,
    },
    MergeRunTraces {
        run_id: String,
        events: Vec<RunTraceEvent>,
    },
    RunEnded(RunEndedInput),
    PipelinePhase(PipelinePhaseEvent),
    ElicitationPending {
        item: PendingElicitationItem,
        at: i64,
    },
    ElicitationResolved {
        elicitation_id: String,
        at: i64,
    },
}

/// Result of applying one event to [`StreamStateReducer`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ApplyOutcome {
    pub mutated: bool,
    pub dirty_run_id: Option<String>,
    pub dirty_task_key: Option<String>,
}

fn fold_tracked_boundaries(boundaries: &[TrackedReplyBoundary]) -> (Vec<String>, Vec<String>) {
    let mut retained: Vec<(String, Option<AssistantMessagePhase>)> = Vec::new();
    let mut pending: Vec<(String, Option<AssistantMessagePhase>)> = Vec::new();

    for b in boundaries {
        match b {
            TrackedReplyBoundary::AssistantMessage { text, phase, .. } => {
                let clean = text.trim();
                if !clean.is_empty() {
                    pending.push((clean.to_string(), *phase));
                }
            }
            TrackedReplyBoundary::ToolStart {
                tool_name,
                pre_tool_text,
                ..
            } => {
                let mut candidates = std::mem::take(&mut pending);
                if let Some(pre) = pre_tool_text
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    candidates.push((pre.to_string(), None));
                }
                for (text, phase) in candidates {
                    if !is_brief_pre_tool_commentary(&text, tool_name.as_deref(), phase) {
                        retained.push((text, phase));
                    }
                }
            }
        }
    }

    let has_explicit_final = retained
        .iter()
        .any(|(_, p)| *p == Some(AssistantMessagePhase::FinalAnswer))
        || pending
            .iter()
            .any(|(_, p)| *p == Some(AssistantMessagePhase::FinalAnswer));

    let effective_pending: Vec<String> = pending
        .into_iter()
        .filter(|(_, p)| !has_explicit_final || *p != Some(AssistantMessagePhase::Commentary))
        .map(|(text, _)| text)
        .collect();

    let retained_segments: Vec<String> = retained.into_iter().map(|(text, _)| text).collect();
    (retained_segments, effective_pending)
}

fn boundaries_from_trace_events(events: &[RunTraceEvent]) -> Vec<TrackedReplyBoundary> {
    let mut out = Vec::new();
    for ev in events {
        match &ev.payload {
            RunTraceEventPayload::AssistantMessage { text, phase, .. } => {
                let clean = text.trim();
                if !clean.is_empty() {
                    out.push(TrackedReplyBoundary::AssistantMessage {
                        seq: ev.seq,
                        text: clean.to_string(),
                        phase: *phase,
                    });
                }
            }
            RunTraceEventPayload::ToolStart { tool_name, .. } => {
                out.push(TrackedReplyBoundary::ToolStart {
                    seq: ev.seq,
                    tool_name: Some(tool_name.clone()),
                    pre_tool_text: None,
                });
            }
            _ => {}
        }
    }
    out
}

fn merge_tracked_boundaries(
    existing: &[TrackedReplyBoundary],
    incoming: &[TrackedReplyBoundary],
) -> Vec<TrackedReplyBoundary> {
    let mut by_seq: BTreeMap<u64, TrackedReplyBoundary> = BTreeMap::new();
    for item in existing {
        by_seq.insert(item.seq(), item.clone());
    }
    for item in incoming {
        let seq = item.seq();
        match (by_seq.get(&seq), item) {
            (
                Some(TrackedReplyBoundary::AssistantMessage {
                    text: prev_text,
                    phase: prev_phase,
                    ..
                }),
                TrackedReplyBoundary::AssistantMessage {
                    text: inc_text,
                    phase: inc_phase,
                    ..
                },
            ) => {
                // Keep the longer (untruncated live delta) version when the same trace seq
                // arrives from both live WS and HTTP hydration.
                let text = if inc_text.len() > prev_text.len() {
                    inc_text.clone()
                } else {
                    prev_text.clone()
                };
                let phase = inc_phase.or(*prev_phase);
                by_seq.insert(
                    seq,
                    TrackedReplyBoundary::AssistantMessage { seq, text, phase },
                );
            }
            (
                Some(TrackedReplyBoundary::ToolStart {
                    tool_name: prev_tool,
                    pre_tool_text: prev_pre,
                    ..
                }),
                TrackedReplyBoundary::ToolStart {
                    tool_name: inc_tool,
                    pre_tool_text: inc_pre,
                    ..
                },
            ) => {
                let pre_tool_text = match (prev_pre, inc_pre) {
                    (Some(p), Some(i)) if i.len() > p.len() => Some(i.clone()),
                    (Some(p), _) => Some(p.clone()),
                    (None, Some(i)) => Some(i.clone()),
                    (None, None) => None,
                };
                let tool_name = inc_tool.clone().or_else(|| prev_tool.clone());
                by_seq.insert(
                    seq,
                    TrackedReplyBoundary::ToolStart {
                        seq,
                        tool_name,
                        pre_tool_text,
                    },
                );
            }
            _ => {
                by_seq.insert(seq, item.clone());
            }
        }
    }
    by_seq.into_values().collect()
}

fn trace_step_key(event: &RunTraceEvent) -> Option<String> {
    match &event.payload {
        RunTraceEventPayload::Thinking { text, .. } => {
            if text.trim().is_empty() {
                None
            } else {
                Some(format!("thinking:{}", event.seq))
            }
        }
        RunTraceEventPayload::ToolStart { call_id, .. }
        | RunTraceEventPayload::ToolEnd { call_id, .. } => Some(format!("tool:{call_id}")),
        _ => None,
    }
}

fn trim_timestamp_map(map: &mut HashMap<String, i64>, max_entries: usize) {
    if map.len() <= max_entries {
        return;
    }
    let mut entries: Vec<(String, i64)> = map.iter().map(|(k, v)| (k.clone(), *v)).collect();
    entries.sort_by_key(|(_, ts)| *ts);
    let drop_count = entries.len() - max_entries;
    for (k, _) in entries.into_iter().take(drop_count) {
        map.remove(&k);
    }
}

fn terminal_status_str(status: RunTerminalStatus) -> &'static str {
    match status {
        RunTerminalStatus::Succeeded => "succeeded",
        RunTerminalStatus::Failed => "failed",
        RunTerminalStatus::Cancelled => "cancelled",
    }
}

/// Pure, deterministic client streaming state reducer mirroring `streamStore.ts`.
#[derive(Debug, Clone, Default)]
pub struct StreamStateReducer {
    pub ws_connected: bool,
    pub last_event_at: i64,
    pub last_stream_seq: Option<u64>,
    /// Latest applied HTTP snapshot timestamps to prevent out-of-order snapshots from resurrecting runs.
    pub last_global_snapshot_at: i64,
    pub last_project_snapshot_at: HashMap<String, i64>,
    pub active_runs: HashMap<String, LiveRunInfo>,
    /// Lightweight per-task derived index maps isolated from high-frequency delta/trace dispatches.
    pub active_run_status_by_task_key: HashMap<String, String>,
    pub pending_elicitation_count_by_task_key: HashMap<String, usize>,
    /// Per-run lifecycle timestamps (same clock domain as `sync_snapshot.snapshot_at`).
    pub run_started_at_by_id: HashMap<String, i64>,
    pub run_ended_at_by_id: HashMap<String, i64>,
    pub elicitation_seen_at_by_id: HashMap<String, i64>,
    pub run_phase_by_run: HashMap<String, RunPhaseInfo>,
    pub deltas_by_run: HashMap<String, LiveDeltaState>,
    pub logs_by_run: HashMap<String, Vec<LiveLogLine>>,
    pub traces_by_run: HashMap<String, Vec<RunTraceEvent>>,
    /// Cumulative step count (thinking + unique tool callIds) per run, immune to ring truncation.
    pub step_count_by_run: HashMap<String, usize>,
    seen_step_keys_by_run: HashMap<String, HashSet<String>>,
    pub recent_completed_trace_run_ids: Vec<String>,
    pub pending_elicitations: Vec<PendingElicitationItem>,
    pub resolved_elicitation_ids: HashMap<String, i64>,
    pub phases_by_task: HashMap<String, PipelinePhaseInfo>,
    pub ended_runs_by_task: HashMap<String, Vec<EndedRunInfo>>,
    pub ended_phases_by_task: HashMap<String, Vec<EndedPhaseInfo>>,
    pub settled_runs_by_task: HashMap<String, Vec<SettledRunSnapshot>>,
}

impl StreamStateReducer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_ws_connected(&mut self, connected: bool) {
        self.ws_connected = connected;
    }

    /// Applies a stream envelope guarded by a monotonic transport sequence number.
    /// Drops duplicate or out-of-order envelopes (`seq <= last_stream_seq`).
    pub fn apply_sequenced(&mut self, seq: u64, event: StreamEvent) -> Option<ApplyOutcome> {
        if let Some(last) = self.last_stream_seq
            && seq <= last
        {
            return None;
        }
        self.last_stream_seq = Some(seq);
        Some(self.apply(event))
    }

    /// Resets the transport sequence high-water mark (e.g. after runtime restart / `StreamResync`).
    pub fn reset_stream_seq(&mut self, new_seq: Option<u64>) {
        self.last_stream_seq = new_seq;
    }

    pub fn apply(&mut self, event: StreamEvent) -> ApplyOutcome {
        match event {
            StreamEvent::SyncSnapshot(input) => {
                let mutated = self.sync_snapshot(input);
                ApplyOutcome {
                    mutated,
                    dirty_run_id: None,
                    dirty_task_key: None,
                }
            }
            StreamEvent::RunStarted { run, at } => {
                let run_id = run.id.clone();
                let task_key = run
                    .task_id
                    .as_deref()
                    .map(|tid| stream_task_key(run.project_id.as_deref(), tid));
                self.handle_run_started(run, at);
                ApplyOutcome {
                    mutated: true,
                    dirty_run_id: Some(run_id),
                    dirty_task_key: task_key,
                }
            }
            StreamEvent::RunPhase {
                run_id,
                phase,
                worker_mode,
                at,
            } => {
                let mutated = self.handle_run_phase(&run_id, phase, worker_mode, at);
                let task_key = self.task_key_for_run(&run_id);
                ApplyOutcome {
                    mutated,
                    dirty_run_id: mutated.then_some(run_id),
                    dirty_task_key: if mutated { task_key } else { None },
                }
            }
            StreamEvent::RunDelta {
                run_id,
                kind,
                text,
                at,
            } => {
                let mutated = self.handle_run_delta(&run_id, kind, &text, at);
                let task_key = self.task_key_for_run(&run_id);
                ApplyOutcome {
                    mutated,
                    dirty_run_id: mutated.then_some(run_id),
                    dirty_task_key: if mutated { task_key } else { None },
                }
            }
            StreamEvent::RunLog {
                run_id,
                stream,
                text,
                at,
            } => {
                let mutated = self.handle_run_log(&run_id, &stream, &text, at);
                let task_key = self.task_key_for_run(&run_id);
                ApplyOutcome {
                    mutated,
                    dirty_run_id: mutated.then_some(run_id),
                    dirty_task_key: if mutated { task_key } else { None },
                }
            }
            StreamEvent::RunTrace { run_id, event, at } => {
                let mutated = self.handle_run_trace(&run_id, event, at);
                let task_key = self.task_key_for_run(&run_id);
                ApplyOutcome {
                    mutated,
                    dirty_run_id: mutated.then_some(run_id),
                    dirty_task_key: if mutated { task_key } else { None },
                }
            }
            StreamEvent::MergeRunTraces { run_id, events } => {
                let mutated = self.merge_run_traces(&run_id, events);
                let task_key = self.task_key_for_run(&run_id);
                ApplyOutcome {
                    mutated,
                    dirty_run_id: mutated.then_some(run_id),
                    dirty_task_key: if mutated { task_key } else { None },
                }
            }
            StreamEvent::RunEnded(input) => {
                let run_id = input.run_id.clone();
                let task_key = input
                    .task_id
                    .as_deref()
                    .map(|tid| stream_task_key(input.project_id.as_deref(), tid))
                    .or_else(|| self.task_key_for_run(&run_id));
                self.handle_run_ended(input);
                ApplyOutcome {
                    mutated: true,
                    dirty_run_id: Some(run_id),
                    dirty_task_key: task_key,
                }
            }
            StreamEvent::PipelinePhase(input) => {
                let task_key = pipeline_phase_key(input.project_id.as_deref(), &input.task_id);
                let mutated = self.handle_pipeline_phase(input);
                ApplyOutcome {
                    mutated,
                    dirty_run_id: None,
                    dirty_task_key: mutated.then_some(task_key),
                }
            }
            StreamEvent::ElicitationPending { item, at } => {
                let task_key = stream_task_key(item.project_id.as_deref(), &item.task_id);
                let run_id = item.run_id.clone();
                self.handle_elicitation_pending(item, at);
                ApplyOutcome {
                    mutated: true,
                    dirty_run_id: Some(run_id),
                    dirty_task_key: Some(task_key),
                }
            }
            StreamEvent::ElicitationResolved { elicitation_id, at } => {
                let task_key = self
                    .pending_elicitations
                    .iter()
                    .find(|e| e.elicitation_id == elicitation_id)
                    .map(|e| stream_task_key(e.project_id.as_deref(), &e.task_id));
                self.handle_elicitation_resolved(&elicitation_id, at);
                ApplyOutcome {
                    mutated: true,
                    dirty_run_id: None,
                    dirty_task_key: task_key,
                }
            }
        }
    }

    pub fn task_key_for_run(&self, run_id: &str) -> Option<String> {
        self.active_runs.get(run_id).and_then(|r| {
            r.task_id
                .as_deref()
                .map(|tid| stream_task_key(r.project_id.as_deref(), tid))
        })
    }

    fn recompute_active_run_index(&mut self) {
        self.active_run_status_by_task_key.clear();
        for run in self.active_runs.values() {
            if run.status != "running" {
                continue;
            }
            if let Some(ref tid) = run.task_id {
                self.active_run_status_by_task_key.insert(
                    stream_task_key(run.project_id.as_deref(), tid),
                    "running".to_string(),
                );
            }
        }
    }

    fn recompute_elicitation_index(&mut self) {
        self.pending_elicitation_count_by_task_key.clear();
        for item in &self.pending_elicitations {
            if item.task_id.is_empty() {
                continue;
            }
            let key = stream_task_key(item.project_id.as_deref(), &item.task_id);
            *self
                .pending_elicitation_count_by_task_key
                .entry(key)
                .or_insert(0) += 1;
        }
    }

    fn prune_traces_and_steps(&mut self) {
        let mut keep: HashSet<String> = self.active_runs.keys().cloned().collect();
        for list in self.settled_runs_by_task.values() {
            for snap in list {
                keep.insert(snap.run.id.clone());
            }
        }
        for id in &self.recent_completed_trace_run_ids {
            keep.insert(id.clone());
        }
        self.traces_by_run.retain(|id, _| keep.contains(id));
        self.logs_by_run.retain(|id, _| keep.contains(id));
        self.step_count_by_run.retain(|id, _| keep.contains(id));
        self.seen_step_keys_by_run.retain(|id, _| keep.contains(id));
    }

    fn remove_expired_settled_internal(&mut self, now: i64) -> bool {
        let mut changed = false;
        self.settled_runs_by_task.retain(|_, list| {
            let before = list.len();
            list.retain(|snap| now - snap.settled_local_at < SETTLED_RUN_TTL_MS);
            if list.len() != before {
                changed = true;
            }
            !list.is_empty()
        });
        changed
    }

    fn is_project_covered_by_newer(
        &self,
        scope_project_id: Option<&str>,
        project_id: Option<&str>,
        snapshot_at: i64,
    ) -> bool {
        if scope_project_id.is_some() {
            return false;
        }
        let Some(pid) = project_id else {
            return false;
        };
        self.last_project_snapshot_at.get(pid).copied().unwrap_or(0) > snapshot_at
    }

    pub fn sync_snapshot(&mut self, input: SyncSnapshotInput) -> bool {
        let snapshot_at = input.snapshot_at;
        let scope_project_id = input.scope_project_id.as_deref();

        // Snapshot monotonicity guard across global and per-project HTTP snapshots.
        if let Some(scope) = scope_project_id {
            let latest_for_scope = self.last_global_snapshot_at.max(
                self.last_project_snapshot_at
                    .get(scope)
                    .copied()
                    .unwrap_or(0),
            );
            if snapshot_at < latest_for_scope {
                return false;
            }
        } else if snapshot_at < self.last_global_snapshot_at {
            return false;
        }

        let now = now_ms();

        if let Some(runs) = input.runs {
            let mut merged: HashMap<String, LiveRunInfo> = HashMap::new();
            for (id, existing) in &self.active_runs {
                if let Some(scope) = scope_project_id {
                    if existing.project_id.as_deref().is_some_and(|p| p != scope) {
                        merged.insert(id.clone(), existing.clone());
                    }
                } else if self.is_project_covered_by_newer(
                    scope_project_id,
                    existing.project_id.as_deref(),
                    snapshot_at,
                ) {
                    merged.insert(id.clone(), existing.clone());
                }
            }
            for mut r in runs {
                if r.status != "running" {
                    continue;
                }
                if let Some(scope) = scope_project_id
                    && r.project_id.is_none()
                {
                    r.project_id = Some(scope.to_string());
                }
                if self.is_project_covered_by_newer(
                    scope_project_id,
                    r.project_id.as_deref(),
                    snapshot_at,
                ) {
                    continue;
                }
                if let Some(&ended_at) = self.run_ended_at_by_id.get(&r.id)
                    && ended_at >= snapshot_at
                {
                    continue;
                }
                merged.insert(r.id.clone(), r);
            }

            let mut removed_runs: Vec<LiveRunInfo> = Vec::new();
            for (id, existing) in &self.active_runs {
                if merged.contains_key(id) {
                    continue;
                }
                if let Some(scope) = scope_project_id
                    && existing.project_id.as_deref().is_some_and(|p| p != scope)
                {
                    continue;
                }
                if self.is_project_covered_by_newer(
                    scope_project_id,
                    existing.project_id.as_deref(),
                    snapshot_at,
                ) {
                    continue;
                }
                if let Some(&started_at) = self.run_started_at_by_id.get(id)
                    && started_at >= snapshot_at
                {
                    merged.insert(id.clone(), existing.clone());
                } else {
                    removed_runs.push(existing.clone());
                }
            }

            if !removed_runs.is_empty() {
                self.remove_expired_settled_internal(now);
                for removed in removed_runs {
                    let prev_ended = self
                        .run_ended_at_by_id
                        .get(&removed.id)
                        .copied()
                        .unwrap_or(0);
                    self.run_ended_at_by_id
                        .insert(removed.id.clone(), prev_ended.max(snapshot_at));

                    if let Some(ref tid) = removed.task_id
                        && removed.action != "summarize"
                        && removed.action != "ask"
                    {
                        let key = pipeline_phase_key(removed.project_id.as_deref(), tid);
                        let prev_delta = self.deltas_by_run.get(&removed.id).cloned();
                        let entry = self.settled_runs_by_task.entry(key).or_default();
                        if !entry.iter().any(|s| s.run.id == removed.id) {
                            let mut settled_run = removed.clone();
                            settled_run.status = "succeeded".to_string();
                            settled_run.ended_at = Some(snapshot_at);
                            if entry.len() >= 4 {
                                let drain = entry.len() - 3;
                                entry.drain(0..drain);
                            }
                            entry.push(SettledRunSnapshot {
                                run: settled_run,
                                delta: prev_delta,
                                ended_at: snapshot_at,
                                settled_local_at: now,
                            });
                        }
                    }

                    self.recent_completed_trace_run_ids
                        .retain(|id| id != &removed.id);
                    self.recent_completed_trace_run_ids.push(removed.id);
                }
                trim_timestamp_map(&mut self.run_ended_at_by_id, 200);
                if self.recent_completed_trace_run_ids.len() > MAX_RETAINED_COMPLETED_TRACES {
                    let drop =
                        self.recent_completed_trace_run_ids.len() - MAX_RETAINED_COMPLETED_TRACES;
                    self.recent_completed_trace_run_ids.drain(0..drop);
                }
            }

            self.active_runs = merged;
            let active_keys: HashSet<String> = self.active_runs.keys().cloned().collect();
            self.deltas_by_run.retain(|id, _| active_keys.contains(id));
            self.run_phase_by_run
                .retain(|id, _| active_keys.contains(id));
            self.run_started_at_by_id
                .retain(|id, _| active_keys.contains(id));
            self.prune_traces_and_steps();
            self.recompute_active_run_index();
        }

        if let Some(elicitations) = input.elicitations {
            let mut seen = HashSet::new();
            let mut merged_list: Vec<PendingElicitationItem> = Vec::new();

            for e in &self.pending_elicitations {
                if self
                    .resolved_elicitation_ids
                    .contains_key(&e.elicitation_id)
                {
                    continue;
                }
                if let Some(scope) = scope_project_id {
                    if e.project_id.as_deref().is_some_and(|p| p != scope)
                        && seen.insert(e.elicitation_id.clone())
                    {
                        merged_list.push(e.clone());
                    }
                } else if self.is_project_covered_by_newer(
                    scope_project_id,
                    e.project_id.as_deref(),
                    snapshot_at,
                ) && seen.insert(e.elicitation_id.clone())
                {
                    merged_list.push(e.clone());
                }
            }
            for mut e in elicitations {
                if self
                    .resolved_elicitation_ids
                    .contains_key(&e.elicitation_id)
                {
                    continue;
                }
                if let Some(scope) = scope_project_id
                    && e.project_id.is_none()
                {
                    e.project_id = Some(scope.to_string());
                }
                if self.is_project_covered_by_newer(
                    scope_project_id,
                    e.project_id.as_deref(),
                    snapshot_at,
                ) {
                    continue;
                }
                if seen.insert(e.elicitation_id.clone()) {
                    merged_list.push(e);
                }
            }
            for e in &self.pending_elicitations {
                if seen.contains(&e.elicitation_id)
                    || self
                        .resolved_elicitation_ids
                        .contains_key(&e.elicitation_id)
                {
                    continue;
                }
                if let Some(scope) = scope_project_id
                    && e.project_id.as_deref().is_some_and(|p| p != scope)
                {
                    continue;
                }
                if self.is_project_covered_by_newer(
                    scope_project_id,
                    e.project_id.as_deref(),
                    snapshot_at,
                ) {
                    continue;
                }
                if let Some(&seen_at) = self.elicitation_seen_at_by_id.get(&e.elicitation_id)
                    && seen_at >= snapshot_at
                    && seen.insert(e.elicitation_id.clone())
                {
                    merged_list.push(e.clone());
                }
            }

            self.pending_elicitations = merged_list;
            self.elicitation_seen_at_by_id
                .retain(|id, _| seen.contains(id));
            self.recompute_elicitation_index();
        }

        if let Some(scope) = scope_project_id {
            let prev = self
                .last_project_snapshot_at
                .get(scope)
                .copied()
                .unwrap_or(0);
            self.last_project_snapshot_at
                .insert(scope.to_string(), prev.max(snapshot_at));
        } else {
            self.last_global_snapshot_at = self.last_global_snapshot_at.max(snapshot_at);
        }

        true
    }

    pub fn handle_run_started(&mut self, run: LiveRunInfo, at: i64) {
        let key = run
            .task_id
            .as_deref()
            .map(|tid| pipeline_phase_key(run.project_id.as_deref(), tid));

        if let Some(ref k) = key {
            if let Some(list) = self.ended_runs_by_task.get_mut(k) {
                list.retain(|e| e.run_id != run.id);
                if list.is_empty() {
                    self.ended_runs_by_task.remove(k);
                }
            }
            if let Some(list) = self.settled_runs_by_task.get_mut(k) {
                list.retain(|s| s.run.id != run.id);
                if list.is_empty() {
                    self.settled_runs_by_task.remove(k);
                }
            }
        }

        self.run_phase_by_run.remove(&run.id);
        self.run_ended_at_by_id.remove(&run.id);

        let run_id = run.id.clone();
        self.active_runs.insert(run_id.clone(), run);
        self.run_started_at_by_id.insert(run_id.clone(), at);
        self.deltas_by_run.insert(
            run_id.clone(),
            LiveDeltaState {
                updated_at: at,
                ..Default::default()
            },
        );
        self.logs_by_run.insert(run_id.clone(), Vec::new());
        self.traces_by_run.insert(run_id.clone(), Vec::new());
        self.step_count_by_run.insert(run_id.clone(), 0);
        self.seen_step_keys_by_run.insert(run_id, HashSet::new());
        self.last_event_at = self.last_event_at.max(at);
        self.recompute_active_run_index();
    }

    pub fn handle_run_phase(
        &mut self,
        run_id: &str,
        phase: RunExecutionPhase,
        worker_mode: Option<RunWorkerMode>,
        at: i64,
    ) -> bool {
        if !self.active_runs.contains_key(run_id) && self.run_ended_at_by_id.contains_key(run_id) {
            return false;
        }
        self.last_event_at = self.last_event_at.max(at);
        self.run_phase_by_run.insert(
            run_id.to_string(),
            RunPhaseInfo {
                phase,
                worker_mode,
                at,
            },
        );
        true
    }

    pub fn handle_run_delta(&mut self, run_id: &str, kind: DeltaKind, text: &str, at: i64) -> bool {
        if !self.active_runs.contains_key(run_id) && self.run_ended_at_by_id.contains_key(run_id) {
            return false;
        }
        let delta = self.deltas_by_run.entry(run_id.to_string()).or_default();
        match kind {
            DeltaKind::Thinking => {
                delta.thinking.push_str(text);
            }
            DeltaKind::Text => {
                if delta.needs_text_break
                    && !delta.text.trim().is_empty()
                    && !text.trim().is_empty()
                {
                    if !delta.text.ends_with("\n\n") {
                        if delta.text.ends_with('\n') {
                            delta.text.push('\n');
                        } else {
                            delta.text.push_str("\n\n");
                        }
                    }
                    delta.needs_text_break = false;
                }
                delta.text.push_str(text);
                delta.segment_text.push_str(text);
            }
        }
        delta.updated_at = delta.updated_at.max(at);
        if !text.is_empty() {
            self.run_phase_by_run.remove(run_id);
        }
        self.last_event_at = self.last_event_at.max(at);
        true
    }

    pub fn handle_run_log(&mut self, run_id: &str, stream: &str, text: &str, at: i64) -> bool {
        if !self.active_runs.contains_key(run_id) && self.run_ended_at_by_id.contains_key(run_id) {
            return false;
        }
        let logs = self.logs_by_run.entry(run_id.to_string()).or_default();
        if logs.len() >= MAX_STREAM_LOG_LINES {
            let drop = logs.len() - MAX_STREAM_LOG_LINES + 1;
            logs.drain(0..drop);
        }
        logs.push(LiveLogLine {
            stream: stream.to_string(),
            text: text.to_string(),
            at,
        });
        self.last_event_at = self.last_event_at.max(at);
        true
    }

    pub fn handle_run_trace(&mut self, run_id: &str, event: RunTraceEvent, at: i64) -> bool {
        if !self.active_runs.contains_key(run_id) && self.run_ended_at_by_id.contains_key(run_id) {
            return false;
        }
        let traces = self.traces_by_run.entry(run_id.to_string()).or_default();
        if let Some(last) = traces.last()
            && last.seq >= event.seq
        {
            return false;
        }

        let is_boundary = matches!(
            &event.payload,
            RunTraceEventPayload::ToolStart { .. } | RunTraceEventPayload::AssistantMessage { .. }
        );
        if is_boundary {
            let delta = self.deltas_by_run.entry(run_id.to_string()).or_default();
            if !delta.text.trim().is_empty() && !delta.needs_text_break {
                delta.needs_text_break = true;
            }
            let seg_trimmed = delta.segment_text.trim().to_string();
            let seed_boundaries = if delta.has_tracked_segments {
                delta.tracked_boundaries.clone()
            } else {
                merge_tracked_boundaries(
                    &boundaries_from_trace_events(traces),
                    &delta.tracked_boundaries,
                )
            };
            let mut incoming = Vec::new();
            match &event.payload {
                RunTraceEventPayload::AssistantMessage { text, phase, .. } => {
                    let ev_trimmed = text.trim();
                    let chosen = if seg_trimmed.len() >= ev_trimmed.len() {
                        seg_trimmed
                    } else {
                        ev_trimmed.to_string()
                    };
                    if !chosen.is_empty() {
                        incoming.push(TrackedReplyBoundary::AssistantMessage {
                            seq: event.seq,
                            text: chosen,
                            phase: *phase,
                        });
                    }
                }
                RunTraceEventPayload::ToolStart { tool_name, .. } => {
                    incoming.push(TrackedReplyBoundary::ToolStart {
                        seq: event.seq,
                        tool_name: Some(tool_name.clone()),
                        pre_tool_text: (!seg_trimmed.is_empty()).then_some(seg_trimmed),
                    });
                }
                _ => {}
            }
            let merged = merge_tracked_boundaries(&seed_boundaries, &incoming);
            let (retained, pending) = fold_tracked_boundaries(&merged);
            delta.segment_text.clear();
            delta.has_tracked_segments = true;
            delta.tracked_boundaries = merged;
            delta.retained_segments = retained;
            delta.pending_segments = pending;
            delta.updated_at = delta.updated_at.max(at);
        }

        if let Some(step_key) = trace_step_key(&event) {
            let seen = self
                .seen_step_keys_by_run
                .entry(run_id.to_string())
                .or_default();
            if seen.insert(step_key) {
                self.step_count_by_run
                    .insert(run_id.to_string(), seen.len());
            }
        }

        if traces.len() >= MAX_STREAM_TRACE_EVENTS {
            let drop = traces.len() - MAX_STREAM_TRACE_EVENTS + 1;
            traces.drain(0..drop);
        }
        traces.push(event);
        self.last_event_at = self.last_event_at.max(at);
        true
    }

    pub fn merge_run_traces(&mut self, run_id: &str, events: Vec<RunTraceEvent>) -> bool {
        if events.is_empty() {
            return false;
        }
        let mut by_seq: BTreeMap<u64, RunTraceEvent> = BTreeMap::new();
        for ev in events {
            by_seq.insert(ev.seq, ev);
        }
        if let Some(existing) = self.traces_by_run.get(run_id) {
            for ev in existing {
                by_seq.insert(ev.seq, ev.clone());
            }
        }
        let sorted_all: Vec<RunTraceEvent> = by_seq.into_values().collect();

        let hydrated_boundaries = boundaries_from_trace_events(&sorted_all);
        if !hydrated_boundaries.is_empty() {
            let delta = self.deltas_by_run.entry(run_id.to_string()).or_default();
            if delta.updated_at == 0 {
                delta.updated_at = now_ms();
            }
            let merged = merge_tracked_boundaries(&delta.tracked_boundaries, &hydrated_boundaries);
            let (retained, pending) = fold_tracked_boundaries(&merged);
            delta.has_tracked_segments = true;
            delta.tracked_boundaries = merged;
            delta.retained_segments = retained;
            delta.pending_segments = pending;
        }

        let seen = self
            .seen_step_keys_by_run
            .entry(run_id.to_string())
            .or_default();
        for ev in &sorted_all {
            if let Some(step_key) = trace_step_key(ev) {
                seen.insert(step_key);
            }
        }
        self.step_count_by_run
            .insert(run_id.to_string(), seen.len());

        let start = sorted_all.len().saturating_sub(MAX_STREAM_TRACE_EVENTS);
        self.traces_by_run
            .insert(run_id.to_string(), sorted_all[start..].to_vec());
        true
    }

    pub fn handle_run_ended(&mut self, input: RunEndedInput) {
        let now = now_ms();
        let prev_run = self.active_runs.remove(&input.run_id);
        let prev_delta = self.deltas_by_run.remove(&input.run_id);
        self.run_started_at_by_id.remove(&input.run_id);
        self.run_phase_by_run.remove(&input.run_id);

        let prev_ended = self
            .run_ended_at_by_id
            .get(&input.run_id)
            .copied()
            .unwrap_or(0);
        self.run_ended_at_by_id
            .insert(input.run_id.clone(), prev_ended.max(input.at));
        trim_timestamp_map(&mut self.run_ended_at_by_id, 200);

        let task_id = input
            .task_id
            .or_else(|| prev_run.as_ref().and_then(|r| r.task_id.clone()));
        let project_id = input
            .project_id
            .or_else(|| prev_run.as_ref().and_then(|r| r.project_id.clone()));

        self.remove_expired_settled_internal(now);

        if let Some(tid) = task_id {
            let key = pipeline_phase_key(project_id.as_deref(), &tid);
            let resolved_action = input
                .action
                .or_else(|| prev_run.as_ref().map(|r| r.action.clone()));

            let ended_entry = self.ended_runs_by_task.entry(key.clone()).or_default();
            if !ended_entry.iter().any(|e| e.run_id == input.run_id) {
                if ended_entry.len() >= 8 {
                    let drop = ended_entry.len() - 7;
                    ended_entry.drain(0..drop);
                }
                ended_entry.push(EndedRunInfo {
                    run_id: input.run_id.clone(),
                    at: input.at,
                    action: resolved_action,
                });
            }

            if input.ephemeral {
                if let Some(snaps) = self.settled_runs_by_task.get_mut(&key) {
                    snaps.retain(|s| s.run.id != input.run_id);
                    if snaps.is_empty() {
                        self.settled_runs_by_task.remove(&key);
                    }
                }
            } else {
                let bridged = self
                    .settled_runs_by_task
                    .get(&key)
                    .and_then(|snaps| snaps.iter().find(|s| s.run.id == input.run_id).cloned());
                let source_run = prev_run.or_else(|| bridged.as_ref().map(|b| b.run.clone()));
                let source_delta = prev_delta.or_else(|| bridged.and_then(|b| b.delta));

                if let Some(mut run) = source_run
                    && run.action != "summarize"
                    && run.action != "ask"
                {
                    run.status = input
                        .status
                        .map(terminal_status_str)
                        .unwrap_or("succeeded")
                        .to_string();
                    run.ended_at = Some(input.at);
                    let snaps = self.settled_runs_by_task.entry(key).or_default();
                    snaps.retain(|s| s.run.id != input.run_id);
                    if snaps.len() >= 4 {
                        let drop = snaps.len() - 3;
                        snaps.drain(0..drop);
                    }
                    snaps.push(SettledRunSnapshot {
                        run,
                        delta: source_delta,
                        ended_at: input.at,
                        settled_local_at: now,
                    });
                }
            }
        }

        self.recent_completed_trace_run_ids
            .retain(|id| id != &input.run_id);
        self.recent_completed_trace_run_ids
            .push(input.run_id.clone());
        if self.recent_completed_trace_run_ids.len() > MAX_RETAINED_COMPLETED_TRACES {
            let drop = self.recent_completed_trace_run_ids.len() - MAX_RETAINED_COMPLETED_TRACES;
            self.recent_completed_trace_run_ids.drain(0..drop);
        }

        self.prune_traces_and_steps();
        self.pending_elicitations
            .retain(|e| e.run_id != input.run_id);
        self.recompute_active_run_index();
        self.recompute_elicitation_index();
        self.last_event_at = self.last_event_at.max(input.at);
    }

    pub fn handle_pipeline_phase(&mut self, input: PipelinePhaseEvent) -> bool {
        let key = pipeline_phase_key(input.project_id.as_deref(), &input.task_id);
        match input.phase {
            None => {
                if let Some(prev) = self.phases_by_task.get(&key)
                    && prev.source_run_id != input.source_run_id
                {
                    return false;
                }
                self.phases_by_task.remove(&key);
                let ended = self.ended_phases_by_task.entry(key).or_default();
                ended.retain(|e| e.source_run_id != input.source_run_id);
                if ended.len() >= 8 {
                    let drop = ended.len() - 7;
                    ended.drain(0..drop);
                }
                ended.push(EndedPhaseInfo {
                    source_run_id: input.source_run_id,
                    at: input.at,
                });
                self.last_event_at = self.last_event_at.max(input.at);
                true
            }
            Some(phase) => {
                let resolved_started_at = self
                    .phases_by_task
                    .get(&key)
                    .filter(|prev| prev.source_run_id == input.source_run_id && prev.phase == phase)
                    .map(|prev| prev.started_at)
                    .unwrap_or_else(|| input.started_at.unwrap_or(input.at));

                if let Some(ended) = self.ended_phases_by_task.get_mut(&key) {
                    ended.retain(|e| e.source_run_id != input.source_run_id);
                    if ended.is_empty() {
                        self.ended_phases_by_task.remove(&key);
                    }
                }

                self.phases_by_task.insert(
                    key,
                    PipelinePhaseInfo {
                        source_run_id: input.source_run_id,
                        phase,
                        started_at: resolved_started_at,
                        check_name: input.check_name,
                    },
                );
                self.last_event_at = self.last_event_at.max(input.at);
                true
            }
        }
    }

    pub fn handle_elicitation_pending(&mut self, item: PendingElicitationItem, at: i64) {
        self.resolved_elicitation_ids.remove(&item.elicitation_id);
        self.elicitation_seen_at_by_id
            .insert(item.elicitation_id.clone(), at);
        self.pending_elicitations
            .retain(|e| e.elicitation_id != item.elicitation_id);
        self.pending_elicitations.push(item);
        self.recompute_elicitation_index();
        self.last_event_at = self.last_event_at.max(at);
    }

    pub fn handle_elicitation_resolved(&mut self, elicitation_id: &str, at: i64) {
        self.resolved_elicitation_ids
            .insert(elicitation_id.to_string(), at);
        if self.resolved_elicitation_ids.len() > 100 {
            let cutoff = at - 10 * 60_000;
            self.resolved_elicitation_ids
                .retain(|k, v| k == elicitation_id || *v >= cutoff);
        }
        self.elicitation_seen_at_by_id.remove(elicitation_id);
        self.pending_elicitations
            .retain(|e| e.elicitation_id != elicitation_id);
        self.recompute_elicitation_index();
        self.last_event_at = self.last_event_at.max(at);
    }

    pub fn clear_pipeline_phases(&mut self) {
        self.phases_by_task.clear();
        self.ended_phases_by_task.clear();
    }

    pub fn clear_ended_runs(&mut self, key: &str, run_ids: &[String]) {
        if let Some(list) = self.ended_runs_by_task.get_mut(key) {
            list.retain(|e| !run_ids.contains(&e.run_id));
            if list.is_empty() {
                self.ended_runs_by_task.remove(key);
            }
        }
    }

    pub fn clear_ended_phases(&mut self, key: &str, source_run_ids: &[String]) {
        if let Some(list) = self.ended_phases_by_task.get_mut(key) {
            list.retain(|e| !source_run_ids.contains(&e.source_run_id));
            if list.is_empty() {
                self.ended_phases_by_task.remove(key);
            }
        }
    }

    pub fn clear_settled_runs(&mut self, key: &str, run_ids: Option<&[String]>) {
        let Some(list) = self.settled_runs_by_task.get_mut(key) else {
            return;
        };
        if let Some(ids) = run_ids {
            list.retain(|s| !ids.contains(&s.run.id));
        } else {
            list.clear();
        }
        if list.is_empty() {
            self.settled_runs_by_task.remove(key);
        }
        self.prune_traces_and_steps();
    }

    pub fn prune_expired_settled_runs(&mut self, now: i64) -> bool {
        let changed = self.remove_expired_settled_internal(now);
        if changed {
            self.prune_traces_and_steps();
        }
        changed
    }

    pub fn reset_all(&mut self) {
        *self = Self::default();
    }

    // -------------------------------------------------------------------------
    // Per-Task Isolated Read Accessors
    // -------------------------------------------------------------------------

    pub fn is_task_running(&self, project_id: Option<&str>, task_id: &str) -> bool {
        let key = stream_task_key(project_id, task_id);
        self.active_run_status_by_task_key
            .get(&key)
            .is_some_and(|s| s == "running")
    }

    pub fn pending_elicitation_count_for_task(
        &self,
        project_id: Option<&str>,
        task_id: &str,
    ) -> usize {
        let key = stream_task_key(project_id, task_id);
        self.pending_elicitation_count_by_task_key
            .get(&key)
            .copied()
            .unwrap_or(0)
    }

    pub fn active_runs_for_task(
        &self,
        project_id: Option<&str>,
        task_id: &str,
    ) -> Vec<&LiveRunInfo> {
        let expected_key = stream_task_key(project_id, task_id);
        self.active_runs
            .values()
            .filter(|r| {
                r.task_id.as_deref().is_some_and(|tid| {
                    stream_task_key(r.project_id.as_deref(), tid) == expected_key
                })
            })
            .collect()
    }

    pub fn delta_for_run(&self, run_id: &str) -> Option<&LiveDeltaState> {
        self.deltas_by_run.get(run_id)
    }

    pub fn traces_for_run(&self, run_id: &str) -> &[RunTraceEvent] {
        self.traces_by_run
            .get(run_id)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub fn logs_for_run(&self, run_id: &str) -> &[LiveLogLine] {
        self.logs_by_run
            .get(run_id)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub fn step_count_for_run(&self, run_id: &str) -> usize {
        self.step_count_by_run.get(run_id).copied().unwrap_or(0)
    }

    pub fn settled_runs_for_task(
        &self,
        project_id: Option<&str>,
        task_id: &str,
    ) -> &[SettledRunSnapshot] {
        let key = stream_task_key(project_id, task_id);
        self.settled_runs_by_task
            .get(&key)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }
}

// =============================================================================
// 60Hz Stream Delta Coalescer
// =============================================================================

/// Summary returned whenever a [`StreamCoalescer`] flushes a batch into [`StreamStateReducer`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FlushReport {
    /// Total raw events pushed into the coalescer before merging.
    pub events_ingested: usize,
    /// Number of coalesced events actually applied to the reducer.
    pub events_applied: usize,
    /// Number of redundant `run.delta` / `run.log` appends collapsed in-place.
    pub coalesced_count: usize,
    pub dirty_runs: Vec<String>,
    pub dirty_tasks: Vec<String>,
    pub flushed_at_ms: i64,
}

/// Deterministic, order-preserving 60Hz event coalescing buffer.
///
/// Adjacent `RunDelta` events for the same `(run_id, kind)` and adjacent `RunLog` events for
/// the same `(run_id, stream)` are merged in-place without reordering past any trace or lifecycle
/// boundary (`tool.start`, `assistant.message`, `run.ended`, etc.).
#[derive(Debug, Default)]
pub struct StreamCoalescer {
    queue: Vec<StreamEvent>,
    ingested_count: usize,
    coalesced_count: usize,
}

impl StreamCoalescer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }

    pub fn pending_len(&self) -> usize {
        self.queue.len()
    }

    pub fn ingested_count(&self) -> usize {
        self.ingested_count
    }

    /// Buffers an event, coalescing adjacent high-frequency `RunDelta` / `RunLog` chunks in-place
    /// while strictly preserving causal ordering relative to traces and lifecycle events.
    pub fn push(&mut self, event: StreamEvent) {
        self.ingested_count += 1;
        match (self.queue.last_mut(), event) {
            (
                Some(StreamEvent::RunDelta {
                    run_id: prev_run,
                    kind: prev_kind,
                    text: prev_text,
                    at: prev_at,
                }),
                StreamEvent::RunDelta {
                    run_id,
                    kind,
                    text,
                    at,
                },
            ) if *prev_run == run_id && *prev_kind == kind => {
                prev_text.push_str(&text);
                *prev_at = (*prev_at).max(at);
                self.coalesced_count += 1;
            }
            (
                Some(StreamEvent::RunLog {
                    run_id: prev_run,
                    stream: prev_stream,
                    text: prev_text,
                    at: prev_at,
                }),
                StreamEvent::RunLog {
                    run_id,
                    stream,
                    text,
                    at,
                },
            ) if *prev_run == run_id && *prev_stream == stream => {
                prev_text.push_str(&text);
                *prev_at = (*prev_at).max(at);
                self.coalesced_count += 1;
            }
            (_, other) => {
                self.queue.push(other);
            }
        }
    }

    /// Drains all buffered events into `reducer` in exact causal order and returns a [`FlushReport`].
    pub fn flush(&mut self, reducer: &mut StreamStateReducer) -> FlushReport {
        if self.queue.is_empty() {
            return FlushReport::default();
        }
        let batch = std::mem::take(&mut self.queue);
        let events_ingested = std::mem::take(&mut self.ingested_count);
        let coalesced_count = std::mem::take(&mut self.coalesced_count);
        let events_applied = batch.len();

        let mut dirty_runs = BTreeSet::new();
        let mut dirty_tasks = BTreeSet::new();

        for ev in batch {
            let outcome = reducer.apply(ev);
            if outcome.mutated {
                if let Some(rid) = outcome.dirty_run_id {
                    dirty_runs.insert(rid);
                }
                if let Some(tk) = outcome.dirty_task_key {
                    dirty_tasks.insert(tk);
                }
            }
        }

        FlushReport {
            events_ingested,
            events_applied,
            coalesced_count,
            dirty_runs: dirty_runs.into_iter().collect(),
            dirty_tasks: dirty_tasks.into_iter().collect(),
            flushed_at_ms: now_ms(),
        }
    }
}

enum CoalescerCommand {
    Event(Box<StreamEvent>),
    FlushNow(oneshot::Sender<FlushReport>),
    Shutdown(oneshot::Sender<FlushReport>),
}

/// Async 60Hz stream coalescer handle backed by a lightweight `tokio` ticker task.
#[derive(Clone)]
pub struct CoalescedStreamHandle {
    tx: mpsc::UnboundedSender<CoalescerCommand>,
    reducer: Arc<RwLock<StreamStateReducer>>,
}

impl CoalescedStreamHandle {
    /// Spawns a 60Hz (`16ms`) coalescing loop writing batches into `reducer` and emitting
    /// [`ClientEvent::StreamBatchFlushed`] to `sink` whenever state actually changes.
    pub fn spawn(
        reducer: Arc<RwLock<StreamStateReducer>>,
        sink: SharedEventSink,
        interval: Duration,
    ) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<CoalescerCommand>();
        let worker_reducer = Arc::clone(&reducer);
        let tick_duration = interval.max(Duration::from_millis(1));

        tokio::spawn(async move {
            let mut coalescer = StreamCoalescer::new();
            let mut ticker = tokio::time::interval(tick_duration);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            let flush_and_emit = |coalescer: &mut StreamCoalescer| -> FlushReport {
                if coalescer.is_empty() {
                    return FlushReport::default();
                }
                let report = {
                    let mut guard = worker_reducer
                        .write()
                        .expect("stream reducer rwlock poisoned");
                    coalescer.flush(&mut guard)
                };
                if report.events_ingested > 0
                    && (!report.dirty_runs.is_empty() || !report.dirty_tasks.is_empty())
                {
                    sink.emit(ClientEvent::StreamBatchFlushed {
                        dirty_runs: report.dirty_runs.clone(),
                        dirty_tasks: report.dirty_tasks.clone(),
                        events_ingested: report.events_ingested,
                        flushed_at_ms: report.flushed_at_ms,
                    });
                }
                report
            };

            loop {
                tokio::select! {
                    biased;
                    cmd = rx.recv() => {
                        match cmd {
                            Some(CoalescerCommand::Event(ev)) => {
                                coalescer.push(*ev);
                            }
                            Some(CoalescerCommand::FlushNow(reply)) => {
                                let report = flush_and_emit(&mut coalescer);
                                let _ = reply.send(report);
                            }
                            Some(CoalescerCommand::Shutdown(reply)) => {
                                let report = flush_and_emit(&mut coalescer);
                                let _ = reply.send(report);
                                break;
                            }
                            None => {
                                let _ = flush_and_emit(&mut coalescer);
                                break;
                            }
                        }
                    }
                    _ = ticker.tick() => {
                        let _ = flush_and_emit(&mut coalescer);
                    }
                }
            }
        });

        Self { tx, reducer }
    }

    pub fn spawn_60hz(reducer: Arc<RwLock<StreamStateReducer>>, sink: SharedEventSink) -> Self {
        Self::spawn(reducer, sink, DEFAULT_COALESCE_INTERVAL)
    }

    pub fn push(&self, event: StreamEvent) -> bool {
        self.tx
            .send(CoalescerCommand::Event(Box::new(event)))
            .is_ok()
    }

    pub async fn flush_now(&self) -> Option<FlushReport> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self.tx.send(CoalescerCommand::FlushNow(reply_tx)).is_err() {
            return None;
        }
        reply_rx.await.ok()
    }

    pub async fn shutdown(&self) -> Option<FlushReport> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self.tx.send(CoalescerCommand::Shutdown(reply_tx)).is_err() {
            return None;
        }
        reply_rx.await.ok()
    }

    pub fn reducer(&self) -> &Arc<RwLock<StreamStateReducer>> {
        &self.reducer
    }
}
