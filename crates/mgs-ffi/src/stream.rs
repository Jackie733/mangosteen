//! UniFFI bindings for `mgs_client::stream::StreamStateReducer`.
//!
//! Exposes deterministic live streaming state reduction, sequence/timestamp monotonicity
//! guards, pre-tool commentary folding, and per-task atomic JSON snapshots to iOS Swift 6.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_client::stream::{
    ApplyOutcome, DeltaKind, EndedPhaseInfo, EndedRunInfo, LiveDeltaState, LiveLogLine,
    LiveRunInfo, PipelinePhaseEvent, PipelinePhaseInfo, PipelinePhaseName, RunEndedInput,
    RunExecutionPhase, RunPhaseInfo, SettledRunSnapshot, StreamEvent, StreamStateReducer,
    SyncSnapshotInput, pipeline_phase_key, stream_task_key,
};
use mgs_protocol::runs::{PendingElicitationItem, RunTerminalStatus, RunTraceEvent, RunWorkerMode};
use serde::Serialize;
use serde_json::Value;

use crate::error::FfiError;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Outcome returned after applying a JSON stream event to [`FfiStreamReducer`].
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiStreamApplyOutcome {
    /// `true` when the event was recognized and passed any sequence monotonicity guard.
    pub applied: bool,
    /// `true` when the event mutated reducer state.
    pub mutated: bool,
    pub dirty_run_id: Option<String>,
    pub dirty_task_key: Option<String>,
}

impl FfiStreamApplyOutcome {
    fn ignored() -> Self {
        Self {
            applied: false,
            mutated: false,
            dirty_run_id: None,
            dirty_task_key: None,
        }
    }

    fn from_applied(outcome: ApplyOutcome) -> Self {
        Self {
            applied: true,
            mutated: outcome.mutated,
            dirty_run_id: outcome.dirty_run_id,
            dirty_task_key: outcome.dirty_task_key,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ActiveRunTaskSnapshot<'a> {
    run: &'a LiveRunInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    phase: Option<&'a RunPhaseInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delta: Option<&'a LiveDeltaState>,
    traces: &'a [RunTraceEvent],
    logs: &'a [LiveLogLine],
    step_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskStreamSnapshot<'a> {
    task_key: String,
    project_id: Option<&'a str>,
    task_id: &'a str,
    ws_connected: bool,
    last_event_at: i64,
    last_stream_seq: Option<u64>,
    is_running: bool,
    pending_elicitation_count: usize,
    active_runs: Vec<ActiveRunTaskSnapshot<'a>>,
    settled_runs: &'a [SettledRunSnapshot],
    ended_runs: &'a [EndedRunInfo],
    pipeline_phase: Option<&'a PipelinePhaseInfo>,
    ended_phases: &'a [EndedPhaseInfo],
    pending_elicitations: Vec<&'a PendingElicitationItem>,
}

/// Thread-safe UniFFI wrapper around `mgs_client::stream::StreamStateReducer`.
#[derive(uniffi::Object)]
pub struct FfiStreamReducer {
    inner: Mutex<StreamStateReducer>,
}

impl FfiStreamReducer {
    fn lock_inner(&self) -> Result<std::sync::MutexGuard<'_, StreamStateReducer>, FfiError> {
        self.inner.lock().map_err(|_| FfiError::ExecutionFailed {
            message: "stream reducer lock poisoned".to_owned(),
        })
    }
}

#[uniffi::export]
impl FfiStreamReducer {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(StreamStateReducer::new()),
        })
    }

    pub fn set_ws_connected(&self, connected: bool) -> Result<(), FfiError> {
        let mut guard = self.lock_inner()?;
        guard.set_ws_connected(connected);
        Ok(())
    }

    pub fn reset_stream_seq(&self, new_seq: Option<u64>) -> Result<(), FfiError> {
        let mut guard = self.lock_inner()?;
        guard.reset_stream_seq(new_seq);
        Ok(())
    }

    pub fn last_stream_seq(&self) -> Result<Option<u64>, FfiError> {
        let guard = self.lock_inner()?;
        Ok(guard.last_stream_seq)
    }

    /// Parses and applies a raw Hub WebSocket / Mobile `stream_event` JSON payload.
    ///
    /// Accepts both raw Hub event objects (`{ "type": "run.delta", ... }`) and wrapped
    /// `TransportEvent::HubEvent` envelopes (`{ "kind": "hub_event", "payload": { ... } }`).
    /// Unrecognized non-stream Hub events (e.g. `task.updated`) are safely ignored with
    /// `applied = false`.
    pub fn apply_event_json(&self, event_json: String) -> Result<FfiStreamApplyOutcome, FfiError> {
        let Some(event) = parse_stream_event_json(&event_json)? else {
            return Ok(FfiStreamApplyOutcome::ignored());
        };
        let mut guard = self.lock_inner()?;
        Ok(FfiStreamApplyOutcome::from_applied(guard.apply(event)))
    }

    /// Applies a JSON stream event guarded by a monotonic transport sequence number.
    /// Drops duplicate or out-of-order envelopes (`seq <= last_stream_seq`) returning
    /// `applied = false`.
    pub fn apply_sequenced_event_json(
        &self,
        seq: u64,
        event_json: String,
    ) -> Result<FfiStreamApplyOutcome, FfiError> {
        let parsed = parse_stream_event_json(&event_json)?;
        let mut guard = self.lock_inner()?;
        if let Some(last) = guard.last_stream_seq
            && seq <= last
        {
            return Ok(FfiStreamApplyOutcome::ignored());
        }
        match parsed {
            Some(event) => match guard.apply_sequenced(seq, event) {
                Some(outcome) => Ok(FfiStreamApplyOutcome::from_applied(outcome)),
                None => Ok(FfiStreamApplyOutcome::ignored()),
            },
            None => {
                // Advance sequence high-water mark even for non-stream Hub events (e.g. task.updated)
                // so replay deduplication remains monotonic across all stream envelopes.
                guard.last_stream_seq = Some(seq);
                Ok(FfiStreamApplyOutcome::ignored())
            }
        }
    }

    /// Returns a compact, task-isolated JSON snapshot containing active runs (with live deltas,
    /// folded commentary segments, traces, logs, step counts), settled runs, pipeline phases,
    /// and pending elicitations for `(project_id, task_id)`.
    pub fn snapshot_task_json(
        &self,
        project_id: Option<String>,
        task_id: String,
    ) -> Result<String, FfiError> {
        let guard = self.lock_inner()?;
        let proj_ref = project_id.as_deref();
        let key = stream_task_key(proj_ref, &task_id);

        let mut active_runs_raw = guard.active_runs_for_task(proj_ref, &task_id);
        active_runs_raw.sort_by(|a, b| {
            a.started_at
                .cmp(&b.started_at)
                .then_with(|| a.id.cmp(&b.id))
        });

        let active_runs: Vec<ActiveRunTaskSnapshot<'_>> = active_runs_raw
            .into_iter()
            .map(|run| ActiveRunTaskSnapshot {
                run,
                phase: guard.run_phase_by_run.get(&run.id),
                delta: guard.delta_for_run(&run.id),
                traces: guard.traces_for_run(&run.id),
                logs: guard.logs_for_run(&run.id),
                step_count: guard.step_count_for_run(&run.id),
            })
            .collect();

        let pending_elicitations: Vec<&PendingElicitationItem> = guard
            .pending_elicitations
            .iter()
            .filter(|e| stream_task_key(e.project_id.as_deref(), &e.task_id) == key)
            .collect();

        let ended_runs = guard
            .ended_runs_by_task
            .get(&key)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let ended_phases = guard
            .ended_phases_by_task
            .get(&key)
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let snapshot = TaskStreamSnapshot {
            task_key: key.clone(),
            project_id: proj_ref,
            task_id: &task_id,
            ws_connected: guard.ws_connected,
            last_event_at: guard.last_event_at,
            last_stream_seq: guard.last_stream_seq,
            is_running: guard.is_task_running(proj_ref, &task_id),
            pending_elicitation_count: guard.pending_elicitation_count_for_task(proj_ref, &task_id),
            active_runs,
            settled_runs: guard.settled_runs_for_task(proj_ref, &task_id),
            ended_runs,
            pipeline_phase: guard.phases_by_task.get(&key),
            ended_phases,
            pending_elicitations,
        };

        serde_json::to_string(&snapshot).map_err(|err| FfiError::ExecutionFailed {
            message: format!("failed to serialize task stream snapshot: {err}"),
        })
    }

    /// Clears all buffered live/settled streaming state for `(project_id, task_id)` without
    /// affecting any other task.
    pub fn clear_task(&self, project_id: Option<String>, task_id: String) -> Result<(), FfiError> {
        let mut guard = self.lock_inner()?;
        let key = pipeline_phase_key(project_id.as_deref(), &task_id);

        let mut removed_run_ids: HashSet<String> = HashSet::new();
        for (run_id, run) in &guard.active_runs {
            if run
                .task_id
                .as_deref()
                .is_some_and(|tid| stream_task_key(run.project_id.as_deref(), tid) == key)
            {
                removed_run_ids.insert(run_id.clone());
            }
        }
        if let Some(settled) = guard.settled_runs_by_task.get(&key) {
            for snap in settled {
                removed_run_ids.insert(snap.run.id.clone());
            }
        }

        for run_id in &removed_run_ids {
            guard.active_runs.remove(run_id);
            guard.run_started_at_by_id.remove(run_id);
            guard.run_phase_by_run.remove(run_id);
            guard.deltas_by_run.remove(run_id);
            guard.logs_by_run.remove(run_id);
            guard.traces_by_run.remove(run_id);
            guard.step_count_by_run.remove(run_id);
        }
        guard
            .recent_completed_trace_run_ids
            .retain(|id| !removed_run_ids.contains(id));

        guard.clear_settled_runs(&key, None);
        guard.ended_runs_by_task.remove(&key);
        guard.phases_by_task.remove(&key);
        guard.ended_phases_by_task.remove(&key);
        guard.active_run_status_by_task_key.remove(&key);

        guard
            .pending_elicitations
            .retain(|e| stream_task_key(e.project_id.as_deref(), &e.task_id) != key);
        guard.pending_elicitation_count_by_task_key.remove(&key);

        Ok(())
    }

    pub fn is_task_running(
        &self,
        project_id: Option<String>,
        task_id: String,
    ) -> Result<bool, FfiError> {
        let guard = self.lock_inner()?;
        Ok(guard.is_task_running(project_id.as_deref(), &task_id))
    }

    pub fn pending_elicitation_count(
        &self,
        project_id: Option<String>,
        task_id: String,
    ) -> Result<u64, FfiError> {
        let guard = self.lock_inner()?;
        Ok(guard.pending_elicitation_count_for_task(project_id.as_deref(), &task_id) as u64)
    }

    pub fn reset_all(&self) -> Result<(), FfiError> {
        let mut guard = self.lock_inner()?;
        guard.reset_all();
        Ok(())
    }
}

fn unwrap_event_envelope(root: Value) -> Value {
    // Support `TransportEvent::HubEvent` JSON directly (`{ "kind": "hub_event", "payload": { ... } }`)
    // as well as mobile wire `stream_event` (`{ "type": "stream_event", "event": { ... } }`).
    if let Some(obj) = root.as_object() {
        if obj.get("kind").and_then(Value::as_str) == Some("hub_event")
            && let Some(payload) = obj.get("payload")
            && payload.is_object()
        {
            return payload.clone();
        }
        if obj.get("type").and_then(Value::as_str) == Some("stream_event")
            && let Some(inner) = obj.get("event")
            && inner.is_object()
        {
            return inner.clone();
        }
    }
    root
}

fn extract_timestamp(obj: &serde_json::Map<String, Value>) -> i64 {
    obj.get("at")
        .and_then(Value::as_i64)
        .or_else(|| obj.get("ts").and_then(Value::as_i64))
        .or_else(|| obj.get("snapshotAt").and_then(Value::as_i64))
        .unwrap_or_else(now_ms)
}

fn parse_live_run(
    run_val: &Value,
    fallback_project_id: Option<&str>,
    fallback_task_id: Option<&str>,
) -> Result<LiveRunInfo, FfiError> {
    let mut normalized = run_val.clone();
    if let Some(obj) = normalized.as_object_mut() {
        if !obj.contains_key("projectId")
            && let Some(pid) = fallback_project_id
        {
            obj.insert("projectId".to_owned(), Value::String(pid.to_owned()));
        }
        if !obj.contains_key("taskId")
            && let Some(tid) = fallback_task_id
        {
            obj.insert("taskId".to_owned(), Value::String(tid.to_owned()));
        }
        if !obj.contains_key("action") {
            obj.insert("action".to_owned(), Value::String("chat".to_owned()));
        }
        if !obj.contains_key("harness") {
            obj.insert("harness".to_owned(), Value::String(String::new()));
        }
        if !obj.contains_key("model") {
            obj.insert("model".to_owned(), Value::String(String::new()));
        }
        if !obj.contains_key("status") {
            obj.insert("status".to_owned(), Value::String("running".to_owned()));
        }
        if !obj.contains_key("startedAt") {
            obj.insert("startedAt".to_owned(), Value::Number(now_ms().into()));
        }
    }
    serde_json::from_value(normalized).map_err(|err| FfiError::InvalidInput {
        message: format!("invalid LiveRunInfo JSON: {err}"),
    })
}

fn parse_stream_event_json(raw: &str) -> Result<Option<StreamEvent>, FfiError> {
    let parsed: Value = serde_json::from_str(raw).map_err(|err| FfiError::InvalidInput {
        message: format!("invalid stream event JSON: {err}"),
    })?;
    let value = unwrap_event_envelope(parsed);
    let Some(obj) = value.as_object() else {
        return Err(FfiError::InvalidInput {
            message: "stream event JSON must be an object".to_owned(),
        });
    };

    let event_type = obj
        .get("type")
        .and_then(Value::as_str)
        .or_else(|| obj.get("kind").and_then(Value::as_str))
        .unwrap_or("");

    let at = extract_timestamp(obj);

    match event_type {
        "sync.snapshot" | "sync_snapshot" => {
            let runs = match obj
                .get("runs")
                .or_else(|| obj.get("activeRuns"))
                .and_then(Value::as_array)
            {
                Some(arr) => {
                    let mut out = Vec::with_capacity(arr.len());
                    for item in arr {
                        out.push(parse_live_run(item, None, None)?);
                    }
                    Some(out)
                }
                None => None,
            };
            let elicitations = match obj
                .get("elicitations")
                .or_else(|| obj.get("pendingElicitations"))
                .and_then(Value::as_array)
            {
                Some(arr) => {
                    let mut out = Vec::with_capacity(arr.len());
                    for item in arr {
                        let parsed_item: PendingElicitationItem =
                            serde_json::from_value(item.clone()).map_err(|err| {
                                FfiError::InvalidInput {
                                    message: format!("invalid PendingElicitationItem JSON: {err}"),
                                }
                            })?;
                        out.push(parsed_item);
                    }
                    Some(out)
                }
                None => None,
            };
            let scope_project_id = obj
                .get("scopeProjectId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            Ok(Some(StreamEvent::SyncSnapshot(SyncSnapshotInput {
                runs,
                elicitations,
                snapshot_at: at,
                scope_project_id,
            })))
        }
        "run.started" => {
            let run_val = obj.get("run").ok_or_else(|| FfiError::InvalidInput {
                message: "run.started missing 'run' object".to_owned(),
            })?;
            let project_id = obj.get("projectId").and_then(Value::as_str);
            let task_id = obj.get("taskId").and_then(Value::as_str);
            let run = parse_live_run(run_val, project_id, task_id)?;
            let event_at = obj
                .get("at")
                .and_then(Value::as_i64)
                .unwrap_or(run.started_at);
            Ok(Some(StreamEvent::RunStarted { run, at: event_at }))
        }
        "run.phase" => {
            let run_id = obj
                .get("runId")
                .and_then(Value::as_str)
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "run.phase missing 'runId'".to_owned(),
                })?
                .to_owned();
            let phase_val = obj.get("phase").ok_or_else(|| FfiError::InvalidInput {
                message: "run.phase missing 'phase'".to_owned(),
            })?;
            let phase: RunExecutionPhase =
                serde_json::from_value(phase_val.clone()).map_err(|err| {
                    FfiError::InvalidInput {
                        message: format!("invalid run.phase value: {err}"),
                    }
                })?;
            let worker_mode: Option<RunWorkerMode> = match obj.get("workerMode") {
                Some(v) if !v.is_null() => {
                    Some(serde_json::from_value(v.clone()).map_err(|err| {
                        FfiError::InvalidInput {
                            message: format!("invalid workerMode value: {err}"),
                        }
                    })?)
                }
                _ => None,
            };
            Ok(Some(StreamEvent::RunPhase {
                run_id,
                phase,
                worker_mode,
                at,
            }))
        }
        "run.delta" => {
            let run_id = obj
                .get("runId")
                .and_then(Value::as_str)
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "run.delta missing 'runId'".to_owned(),
                })?
                .to_owned();
            let kind: DeltaKind = match obj.get("kind") {
                Some(v) => {
                    serde_json::from_value(v.clone()).map_err(|err| FfiError::InvalidInput {
                        message: format!("invalid run.delta kind: {err}"),
                    })?
                }
                None => DeltaKind::Text,
            };
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            Ok(Some(StreamEvent::RunDelta {
                run_id,
                kind,
                text,
                at,
            }))
        }
        "run.log" => {
            let run_id = obj
                .get("runId")
                .and_then(Value::as_str)
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "run.log missing 'runId'".to_owned(),
                })?
                .to_owned();
            let stream = obj
                .get("stream")
                .and_then(Value::as_str)
                .unwrap_or("stdout")
                .to_owned();
            let text = obj
                .get("text")
                .or_else(|| obj.get("chunk"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            Ok(Some(StreamEvent::RunLog {
                run_id,
                stream,
                text,
                at,
            }))
        }
        "run.trace" => {
            let run_id = obj
                .get("runId")
                .and_then(Value::as_str)
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "run.trace missing 'runId'".to_owned(),
                })?
                .to_owned();
            let trace_val = obj.get("event").ok_or_else(|| FfiError::InvalidInput {
                message: "run.trace missing 'event'".to_owned(),
            })?;
            let event: RunTraceEvent =
                serde_json::from_value(trace_val.clone()).map_err(|err| {
                    FfiError::InvalidInput {
                        message: format!("invalid RunTraceEvent JSON: {err}"),
                    }
                })?;
            let trace_at = obj.get("at").and_then(Value::as_i64).unwrap_or(event.ts);
            Ok(Some(StreamEvent::RunTrace {
                run_id,
                event,
                at: trace_at,
            }))
        }
        "run.traces.merge" | "merge_run_traces" => {
            let run_id = obj
                .get("runId")
                .and_then(Value::as_str)
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "merge_run_traces missing 'runId'".to_owned(),
                })?
                .to_owned();
            let events_val = obj.get("events").ok_or_else(|| FfiError::InvalidInput {
                message: "merge_run_traces missing 'events'".to_owned(),
            })?;
            let events: Vec<RunTraceEvent> =
                serde_json::from_value(events_val.clone()).map_err(|err| {
                    FfiError::InvalidInput {
                        message: format!("invalid RunTraceEvent array JSON: {err}"),
                    }
                })?;
            Ok(Some(StreamEvent::MergeRunTraces { run_id, events }))
        }
        "run.ended" => {
            let run_obj = obj.get("run").and_then(Value::as_object);
            let run_id = obj
                .get("runId")
                .and_then(Value::as_str)
                .or_else(|| run_obj.and_then(|r| r.get("id")).and_then(Value::as_str))
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "run.ended missing 'runId' or 'run.id'".to_owned(),
                })?
                .to_owned();
            let project_id = obj
                .get("projectId")
                .and_then(Value::as_str)
                .or_else(|| {
                    run_obj
                        .and_then(|r| r.get("projectId"))
                        .and_then(Value::as_str)
                })
                .map(ToOwned::to_owned);
            let task_id = obj
                .get("taskId")
                .and_then(Value::as_str)
                .or_else(|| {
                    run_obj
                        .and_then(|r| r.get("taskId"))
                        .and_then(Value::as_str)
                })
                .map(ToOwned::to_owned);
            let action = obj
                .get("action")
                .and_then(Value::as_str)
                .or_else(|| {
                    run_obj
                        .and_then(|r| r.get("action"))
                        .and_then(Value::as_str)
                })
                .map(ToOwned::to_owned);
            let status_raw = obj
                .get("status")
                .or_else(|| run_obj.and_then(|r| r.get("status")));
            let status = match status_raw {
                Some(v) if !v.is_null() => {
                    serde_json::from_value::<RunTerminalStatus>(v.clone()).ok()
                }
                _ => None,
            };
            let ended_at = obj
                .get("at")
                .and_then(Value::as_i64)
                .or_else(|| {
                    run_obj
                        .and_then(|r| r.get("endedAt"))
                        .and_then(Value::as_i64)
                })
                .unwrap_or(at);
            let ephemeral = obj
                .get("ephemeral")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Ok(Some(StreamEvent::RunEnded(RunEndedInput {
                run_id,
                at: ended_at,
                project_id,
                task_id,
                action,
                status,
                ephemeral,
            })))
        }
        "pipeline.phase" => {
            let task_id = obj
                .get("taskId")
                .and_then(Value::as_str)
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "pipeline.phase missing 'taskId'".to_owned(),
                })?
                .to_owned();
            let source_run_id = obj
                .get("sourceRunId")
                .and_then(Value::as_str)
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "pipeline.phase missing 'sourceRunId'".to_owned(),
                })?
                .to_owned();
            let project_id = obj
                .get("projectId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let phase: Option<PipelinePhaseName> = match obj.get("phase") {
                Some(v) if !v.is_null() => {
                    Some(serde_json::from_value(v.clone()).map_err(|err| {
                        FfiError::InvalidInput {
                            message: format!("invalid pipeline.phase value: {err}"),
                        }
                    })?)
                }
                _ => None,
            };
            let started_at = obj.get("startedAt").and_then(Value::as_i64);
            let check_name = obj
                .get("checkName")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            Ok(Some(StreamEvent::PipelinePhase(PipelinePhaseEvent {
                project_id,
                task_id,
                source_run_id,
                phase,
                started_at,
                check_name,
                at,
            })))
        }
        "elicitation.pending" => {
            let mut item_val = obj
                .get("item")
                .cloned()
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "elicitation.pending missing 'item'".to_owned(),
                })?;
            if let Some(pid) = obj.get("projectId").and_then(Value::as_str)
                && let Some(item_obj) = item_val.as_object_mut()
                && !item_obj.contains_key("projectId")
            {
                item_obj.insert("projectId".to_owned(), Value::String(pid.to_owned()));
            }
            let item: PendingElicitationItem =
                serde_json::from_value(item_val).map_err(|err| FfiError::InvalidInput {
                    message: format!("invalid elicitation.pending item: {err}"),
                })?;
            let requested_at = obj
                .get("at")
                .and_then(Value::as_i64)
                .unwrap_or(item.requested_at);
            Ok(Some(StreamEvent::ElicitationPending {
                item,
                at: requested_at,
            }))
        }
        "elicitation.resolved" => {
            let elicitation_id = obj
                .get("elicitationId")
                .and_then(Value::as_str)
                .or_else(|| {
                    obj.get("item")
                        .and_then(Value::as_object)
                        .and_then(|item| item.get("elicitationId"))
                        .and_then(Value::as_str)
                })
                .ok_or_else(|| FfiError::InvalidInput {
                    message: "elicitation.resolved missing 'elicitationId'".to_owned(),
                })?
                .to_owned();
            Ok(Some(StreamEvent::ElicitationResolved {
                elicitation_id,
                at,
            }))
        }
        // Non-stream Hub events (e.g. task.created, task.updated, projects.updated, caught_up)
        _ => Ok(None),
    }
}
