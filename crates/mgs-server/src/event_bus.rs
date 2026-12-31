//! Unified Runtime event bus with 32ms stream coalescing, `scope=local` / outbound node-export
//! filtering, and structural sequence replay ring buffer for mobile `sinceSeq` catch-up.
//!
//! Mirrors `src/server/event_bus.ts` with 100% behavioral parity.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_hub::nodes::{LOCAL_NODE_ID, parse_scoped_project_id};
use mgs_protocol::GENERAL_WORKSPACE_ID;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::task::AbortHandle;

pub const STREAM_BATCH_MS: u64 = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeEventSource {
    Local,
    Node,
}

impl RuntimeEventSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Node => "node",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeEventScope {
    All,
    Local,
}

pub type RuntimeEventPredicate = Arc<dyn Fn(&Value, RuntimeEventSource) -> bool + Send + Sync>;
pub type RootCheckFn = Arc<dyn Fn(&str) -> bool + Send + Sync>;
pub type ResolveProjectIdByRootFn = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
pub type RuntimeEventHandler = Arc<dyn Fn(&Value, RuntimeEventSource) + Send + Sync>;
pub type OnSubscriberErrorFn = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Clone, Default)]
pub struct RuntimeEventFilter {
    /// `Some(Local)` excludes `Node` source and any event carrying a remote `nodeId` or scoped `projectId`.
    pub scope: Option<RuntimeEventScope>,
    /// Restrict delivery to events published from a specific source (`Local` or `Node`).
    pub source: Option<RuntimeEventSource>,
    /// Exclude events belonging to the built-in general workspace (`__general__` or general root).
    pub exclude_general_workspace: bool,
    /// Exclude events carrying a remote `nodeId` or remote scoped `projectId`.
    pub exclude_remote_nodes: bool,
    /// Optional custom root check used alongside `exclude_general_workspace`.
    pub is_general_workspace_root: Option<RootCheckFn>,
    /// Optional additional predicate.
    pub predicate: Option<RuntimeEventPredicate>,
}

#[derive(Clone)]
pub struct RuntimeEventBusOptions {
    pub resolve_project_id_by_root: Option<ResolveProjectIdByRootFn>,
    pub is_general_workspace_root: Option<RootCheckFn>,
    pub stream_batch_ms: u64,
    pub max_replay_events: usize,
    pub on_subscriber_error: Option<OnSubscriberErrorFn>,
}

impl Default for RuntimeEventBusOptions {
    fn default() -> Self {
        Self {
            resolve_project_id_by_root: None,
            is_general_workspace_root: None,
            stream_batch_ms: STREAM_BATCH_MS,
            max_replay_events: 1_000,
            on_subscriber_error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SequencedRuntimeEvent {
    pub seq: u64,
    pub source: RuntimeEventSource,
    pub event: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RuntimeEventReplayResult {
    Ok {
        current_seq: u64,
        events: Vec<SequencedRuntimeEvent>,
    },
    WindowExceeded {
        current_seq: u64,
        oldest_seq: Option<u64>,
    },
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn has_remote_node_marker(record: &Map<String, Value>) -> bool {
    if let Some(node_id) = record.get("nodeId").and_then(Value::as_str)
        && !node_id.is_empty()
        && node_id != LOCAL_NODE_ID
    {
        return true;
    }
    if let Some(project_id) = record.get("projectId").and_then(Value::as_str)
        && !project_id.is_empty()
        && parse_scoped_project_id(project_id).is_remote
    {
        return true;
    }
    false
}

/// Returns `true` when an event originated from or references a remote node.
pub fn is_remote_node_event(event: &Value, source: RuntimeEventSource) -> bool {
    if source == RuntimeEventSource::Node {
        return true;
    }
    let Some(obj) = event.as_object() else {
        return false;
    };
    if has_remote_node_marker(obj) {
        return true;
    }
    if let Some(run) = obj.get("run").and_then(Value::as_object)
        && has_remote_node_marker(run)
    {
        return true;
    }
    if let Some(item) = obj.get("item").and_then(Value::as_object)
        && has_remote_node_marker(item)
    {
        return true;
    }
    false
}

fn has_general_workspace_marker(
    record: &Map<String, Value>,
    is_general_root: Option<&dyn Fn(&str) -> bool>,
) -> bool {
    if record.get("projectId").and_then(Value::as_str) == Some(GENERAL_WORKSPACE_ID) {
        return true;
    }
    if let Some(check) = is_general_root
        && let Some(root) = record.get("root").and_then(Value::as_str)
        && !root.is_empty()
        && check(root)
    {
        return true;
    }
    false
}

/// Returns `true` when an event belongs to the built-in general conversation workspace.
pub fn is_general_workspace_event(
    event: &Value,
    is_general_root: Option<&dyn Fn(&str) -> bool>,
) -> bool {
    let Some(obj) = event.as_object() else {
        return false;
    };
    if has_general_workspace_marker(obj, is_general_root) {
        return true;
    }
    if let Some(run) = obj.get("run").and_then(Value::as_object)
        && has_general_workspace_marker(run, is_general_root)
    {
        return true;
    }
    if let Some(item) = obj.get("item").and_then(Value::as_object)
        && has_general_workspace_marker(item, is_general_root)
    {
        return true;
    }
    false
}

pub fn matches_runtime_event_filter(
    event: &Value,
    source: RuntimeEventSource,
    filter: Option<&RuntimeEventFilter>,
    default_is_general_root: Option<&(dyn Fn(&str) -> bool + Send + Sync)>,
) -> bool {
    let Some(filter) = filter else {
        return true;
    };
    if let Some(required_source) = filter.source
        && source != required_source
    {
        return false;
    }
    if (filter.scope == Some(RuntimeEventScope::Local) || filter.exclude_remote_nodes)
        && is_remote_node_event(event, source)
    {
        return false;
    }
    if filter.exclude_general_workspace {
        let check: Option<&dyn Fn(&str) -> bool> = filter
            .is_general_workspace_root
            .as_deref()
            .map(|f| f as &dyn Fn(&str) -> bool)
            .or_else(|| default_is_general_root.map(|f| f as &dyn Fn(&str) -> bool));
        if is_general_workspace_event(event, check) {
            return false;
        }
    }
    if let Some(pred) = &filter.predicate
        && !pred(event, source)
    {
        return false;
    }
    true
}

/// Filter factory for UI WebSocket subscribers (`/ws` vs `/ws?scope=local`).
pub fn create_ui_scope_filter(scope: RuntimeEventScope) -> RuntimeEventFilter {
    RuntimeEventFilter {
        scope: Some(scope),
        ..Default::default()
    }
}

/// Filter factory for outbound `NodeExportTransport` subscribers.
pub fn create_node_export_event_filter(
    is_general_workspace_root: Option<RootCheckFn>,
) -> RuntimeEventFilter {
    RuntimeEventFilter {
        source: Some(RuntimeEventSource::Local),
        exclude_remote_nodes: true,
        exclude_general_workspace: true,
        is_general_workspace_root,
        ..Default::default()
    }
}

fn is_coalescable_stream_event(event: &Value) -> Option<&'static str> {
    let obj = event.as_object()?;
    let event_type = obj.get("type")?.as_str()?;
    let has_run_id = obj.get("runId").and_then(Value::as_str).is_some();
    if !has_run_id {
        return None;
    }
    match event_type {
        "run.delta" if obj.get("text").and_then(Value::as_str).is_some() => Some("run.delta"),
        "run.log" if obj.get("chunk").and_then(Value::as_str).is_some() => Some("run.log"),
        _ => None,
    }
}

struct SubscriberEntry {
    id: u64,
    filter: Option<RuntimeEventFilter>,
    handler: RuntimeEventHandler,
}

struct PendingStreamEntry {
    source: RuntimeEventSource,
    event: Value,
}

struct BusState {
    next_sub_id: u64,
    subscribers: Vec<SubscriberEntry>,
    pending_streams: Vec<PendingStreamEntry>,
    pending_stream_index: HashMap<String, usize>,
    replay_buffer: VecDeque<SequencedRuntimeEvent>,
    next_seq: u64,
    evicted_up_to_seq: u64,
    flush_timer: Option<AbortHandle>,
    disposed: bool,
}

struct BusInner {
    options: RuntimeEventBusOptions,
    state: Mutex<BusState>,
}

/// Unified Runtime event bus supporting typed/JSON broadcast fan-out, 32ms stream coalescing,
/// causal ordering, scope/export filters, and mobile `sinceSeq` replay.
#[derive(Clone)]
pub struct RuntimeEventBus {
    inner: Arc<BusInner>,
}

impl Default for RuntimeEventBus {
    fn default() -> Self {
        Self::new(RuntimeEventBusOptions::default())
    }
}

pub struct RuntimeEventSubscription {
    bus: RuntimeEventBus,
    sub_id: u64,
    active: bool,
}

impl RuntimeEventSubscription {
    pub fn unsubscribe(mut self) {
        if self.active {
            self.active = false;
            self.bus.remove_subscriber(self.sub_id);
        }
    }
}

impl Drop for RuntimeEventSubscription {
    fn drop(&mut self) {
        if self.active {
            self.active = false;
            self.bus.remove_subscriber(self.sub_id);
        }
    }
}

impl RuntimeEventBus {
    pub fn new(options: RuntimeEventBusOptions) -> Self {
        Self {
            inner: Arc::new(BusInner {
                options,
                state: Mutex::new(BusState {
                    next_sub_id: 1,
                    subscribers: Vec::new(),
                    pending_streams: Vec::new(),
                    pending_stream_index: HashMap::new(),
                    replay_buffer: VecDeque::new(),
                    next_seq: 0,
                    evicted_up_to_seq: 0,
                    flush_timer: None,
                    disposed: false,
                }),
            }),
        }
    }

    pub fn subscriber_count(&self) -> usize {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .subscribers
            .len()
    }

    pub fn current_seq(&self) -> u64 {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .next_seq
    }

    pub fn replay_since(
        &self,
        since_seq: u64,
        filter: Option<&RuntimeEventFilter>,
    ) -> RuntimeEventReplayResult {
        let state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let current_seq = state.next_seq;
        if since_seq > current_seq || since_seq < state.evicted_up_to_seq {
            return RuntimeEventReplayResult::WindowExceeded {
                current_seq,
                oldest_seq: state.replay_buffer.front().map(|e| e.seq),
            };
        }
        let default_general = self.inner.options.is_general_workspace_root.as_deref();
        let mut events = Vec::new();
        for item in &state.replay_buffer {
            if item.seq <= since_seq {
                continue;
            }
            if !matches_runtime_event_filter(&item.event, item.source, filter, default_general) {
                continue;
            }
            events.push(item.clone());
        }
        RuntimeEventReplayResult::Ok {
            current_seq,
            events,
        }
    }

    pub fn subscribe(
        &self,
        filter: Option<RuntimeEventFilter>,
        handler: RuntimeEventHandler,
    ) -> RuntimeEventSubscription {
        let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.disposed {
            return RuntimeEventSubscription {
                bus: self.clone(),
                sub_id: 0,
                active: false,
            };
        }
        let id = state.next_sub_id;
        state.next_sub_id += 1;
        state.subscribers.push(SubscriberEntry {
            id,
            filter,
            handler,
        });
        RuntimeEventSubscription {
            bus: self.clone(),
            sub_id: id,
            active: true,
        }
    }

    fn remove_subscriber(&self, sub_id: u64) {
        let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        state.subscribers.retain(|s| s.id != sub_id);
        if state.subscribers.is_empty() {
            Self::clear_pending_streams_locked(&mut state);
        }
    }

    fn clear_pending_streams_locked(state: &mut BusState) {
        if let Some(handle) = state.flush_timer.take() {
            handle.abort();
        }
        state.pending_streams.clear();
        state.pending_stream_index.clear();
    }

    pub fn publish(&self, event: Value, source: RuntimeEventSource) {
        let coalescable_type = is_coalescable_stream_event(&event);
        let default_general = self.inner.options.is_general_workspace_root.as_deref();

        // Fast-path check before enriching when coalescable and no subscribers exist.
        {
            let state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.disposed {
                return;
            }
            if coalescable_type.is_some() && state.subscribers.is_empty() {
                return;
            }
        }

        // Enrich projectId (local only) + timestamp `at`.
        let mut enriched_map = match event {
            Value::Object(map) => map,
            other => {
                let mut m = Map::new();
                m.insert("payload".into(), other);
                m
            }
        };
        let has_project_id = enriched_map
            .get("projectId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
        if !has_project_id
            && source == RuntimeEventSource::Local
            && let Some(root) = enriched_map.get("root").and_then(Value::as_str)
            && let Some(resolver) = &self.inner.options.resolve_project_id_by_root
            && let Some(pid) = resolver(root)
        {
            enriched_map.insert("projectId".into(), Value::String(pid));
        }
        if !enriched_map.contains_key("at") || enriched_map.get("at") == Some(&Value::Null) {
            enriched_map.insert("at".into(), json!(now_ms()));
        }

        if let Some(event_type) = coalescable_type {
            let enriched_val = Value::Object(enriched_map);
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.disposed || state.subscribers.is_empty() {
                return;
            }
            let any_match = state.subscribers.iter().any(|sub| {
                matches_runtime_event_filter(
                    &enriched_val,
                    source,
                    sub.filter.as_ref(),
                    default_general,
                )
            });
            if !any_match {
                return;
            }
            let obj = enriched_val.as_object().expect("object");
            let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
            let node_key = if source == RuntimeEventSource::Node {
                obj.get("nodeId").and_then(Value::as_str).unwrap_or("")
            } else {
                ""
            };
            let run_id = obj.get("runId").and_then(Value::as_str).unwrap_or("");
            let key = format!(
                "{}:{}:{}:{}:{}",
                source.as_str(),
                node_key,
                event_type,
                run_id,
                kind
            );

            if let Some(&idx) = state.pending_stream_index.get(&key) {
                if let Some(existing) = state.pending_streams.get_mut(idx)
                    && let Some(existing_obj) = existing.event.as_object_mut()
                {
                    if event_type == "run.delta" {
                        let prev = existing_obj
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let add = obj.get("text").and_then(Value::as_str).unwrap_or("");
                        existing_obj.insert("text".into(), Value::String(format!("{prev}{add}")));
                    } else {
                        let prev = existing_obj
                            .get("chunk")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let add = obj.get("chunk").and_then(Value::as_str).unwrap_or("");
                        existing_obj.insert("chunk".into(), Value::String(format!("{prev}{add}")));
                    }
                    if let Some(at) = obj.get("at") {
                        existing_obj.insert("at".into(), at.clone());
                    }
                }
            } else {
                let idx = state.pending_streams.len();
                state.pending_stream_index.insert(key, idx);
                state.pending_streams.push(PendingStreamEntry {
                    source,
                    event: enriched_val,
                });
            }

            if state.flush_timer.is_none()
                && let Ok(rt) = tokio::runtime::Handle::try_current()
            {
                let bus = self.clone();
                let batch_ms = self.inner.options.stream_batch_ms;
                let handle = rt.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(batch_ms)).await;
                    bus.flush();
                });
                state.flush_timer = Some(handle.abort_handle());
            }
            return;
        }

        // Structural / discrete event: assign monotonic seq, record in replay buffer, flush pending streams first.
        let (enriched_val, pending_to_flush, subscribers_snapshot) = {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.disposed {
                return;
            }
            state.next_seq += 1;
            let seq = state.next_seq;
            enriched_map.insert("seq".into(), json!(seq));
            let enriched_val = Value::Object(enriched_map);

            if self.inner.options.max_replay_events > 0 {
                state.replay_buffer.push_back(SequencedRuntimeEvent {
                    seq,
                    source,
                    event: enriched_val.clone(),
                });
                if state.replay_buffer.len() > self.inner.options.max_replay_events
                    && let Some(dropped) = state.replay_buffer.pop_front()
                {
                    state.evicted_up_to_seq = dropped.seq;
                }
            }

            if state.subscribers.is_empty() {
                return;
            }

            if let Some(handle) = state.flush_timer.take() {
                handle.abort();
            }
            let pending = std::mem::take(&mut state.pending_streams);
            state.pending_stream_index.clear();
            let subs: Vec<(Option<RuntimeEventFilter>, RuntimeEventHandler)> = state
                .subscribers
                .iter()
                .map(|s| (s.filter.clone(), Arc::clone(&s.handler)))
                .collect();
            (enriched_val, pending, subs)
        };

        for item in pending_to_flush {
            self.dispatch_to_snapshot(&item.event, item.source, &subscribers_snapshot);
        }
        self.dispatch_to_snapshot(&enriched_val, source, &subscribers_snapshot);
    }

    pub fn flush(&self) {
        let (batch, subs) = {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(handle) = state.flush_timer.take() {
                handle.abort();
            }
            if state.pending_streams.is_empty() {
                return;
            }
            if state.disposed || state.subscribers.is_empty() {
                state.pending_streams.clear();
                state.pending_stream_index.clear();
                return;
            }
            let batch = std::mem::take(&mut state.pending_streams);
            state.pending_stream_index.clear();
            let subs: Vec<(Option<RuntimeEventFilter>, RuntimeEventHandler)> = state
                .subscribers
                .iter()
                .map(|s| (s.filter.clone(), Arc::clone(&s.handler)))
                .collect();
            (batch, subs)
        };

        for item in batch {
            self.dispatch_to_snapshot(&item.event, item.source, &subs);
        }
    }

    pub fn dispose(&self) {
        let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        state.disposed = true;
        Self::clear_pending_streams_locked(&mut state);
        state.subscribers.clear();
    }

    fn dispatch_to_snapshot(
        &self,
        event: &Value,
        source: RuntimeEventSource,
        subs: &[(Option<RuntimeEventFilter>, RuntimeEventHandler)],
    ) {
        let default_general = self.inner.options.is_general_workspace_root.as_deref();
        for (filter, handler) in subs {
            if !matches_runtime_event_filter(event, source, filter.as_ref(), default_general) {
                continue;
            }
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                handler(event, source);
            }));
            if let Err(panic_val) = res
                && let Some(on_err) = &self.inner.options.on_subscriber_error
            {
                let msg = if let Some(s) = panic_val.downcast_ref::<&str>() {
                    (*s).to_string()
                } else if let Some(s) = panic_val.downcast_ref::<String>() {
                    s.clone()
                } else {
                    "subscriber panic".to_string()
                };
                on_err(msg);
            }
        }
    }
}
