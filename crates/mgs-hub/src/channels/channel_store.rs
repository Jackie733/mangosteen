//! Persistent state store for single-owner private chat channels (`~/.mangosteen-hub/channels/feishu.json`).
//!
//! Mirrors `src/hub/channels/channel_store.ts`, preserving insertion-ordered eviction
//! for `messages`, `seen`, and `tracked`, atomic `0o600` persistence, and per-node
//! lead/review model override storage.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_core::fs::{AtomicWriteOptions, atomic_write_json, create_dir_all_with_mode};
use mgs_protocol::{HARNESS_IDS, HarnessId, ModelTarget, ReasoningEffort};
use serde::de::{MapAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

const MAX_MESSAGES: usize = 5_000;
const MAX_SEEN: usize = 5_000;
const MAX_TRACKED: usize = 500;
pub const SEEN_TTL_MS: i64 = 24 * 60 * 60 * 1_000;

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRef {
    pub root: String,
    pub task_id: String,
    /// Execution node id (`"local"` or omitted for Primary Hub local projects).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboundKind {
    Ack,
    Result,
    Elicitation,
    Attention,
    Info,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRef {
    pub root: String,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub kind: OutboundKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elicitation_id: Option<String>,
}

impl MessageRef {
    pub fn as_task_ref(&self) -> TaskRef {
        TaskRef {
            root: self.root.clone(),
            task_id: self.task_id.clone(),
            node_id: self
                .node_id
                .as_deref()
                .filter(|n| !n.is_empty() && *n != "local")
                .map(ToString::to_string),
        }
    }
}

/// Insertion-ordered string map matching JavaScript `Record<string, V>` eviction semantics.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderedStringMap<V> {
    entries: Vec<(String, V)>,
}

impl<V> Default for OrderedStringMap<V> {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
        }
    }
}

impl<V> OrderedStringMap<V> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&self, key: &str) -> Option<&V> {
        self.entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.entries.iter().any(|(k, _)| k == key)
    }

    /// Inserts or replaces in place (matching JS `obj[k] = v`).
    pub fn insert_in_place(&mut self, key: String, value: V) {
        if let Some((_, existing)) = self.entries.iter_mut().find(|(k, _)| k == &key) {
            *existing = value;
        } else {
            self.entries.push((key, value));
        }
    }

    /// Moves existing key to the tail or appends (matching JS `delete obj[k]; obj[k] = v`).
    pub fn insert_at_tail(&mut self, key: String, value: V) {
        self.remove(&key);
        self.entries.push((key, value));
    }

    pub fn remove(&mut self, key: &str) -> Option<V> {
        if let Some(pos) = self.entries.iter().position(|(k, _)| k == key) {
            Some(self.entries.remove(pos).1)
        } else {
            None
        }
    }

    pub fn trim_oldest(&mut self, max: usize) {
        if self.entries.len() > max {
            let drop_count = self.entries.len() - max;
            self.entries.drain(0..drop_count);
        }
    }

    pub fn retain_from_front_while_not<F>(&mut self, mut is_expired: F)
    where
        F: FnMut(&str, &V) -> bool,
    {
        let mut drop_count = 0usize;
        for (k, v) in &self.entries {
            if is_expired(k, v) {
                drop_count += 1;
            } else {
                break;
            }
        }
        if drop_count > 0 {
            self.entries.drain(0..drop_count);
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &V)> {
        self.entries.iter().map(|(k, v)| (k.as_str(), v))
    }
}

impl<V: Serialize> Serialize for OrderedStringMap<V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.entries.len()))?;
        for (k, v) in &self.entries {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

impl<'de, V: Deserialize<'de>> Deserialize<'de> for OrderedStringMap<V> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OrderedVisitor<V>(std::marker::PhantomData<V>);

        impl<'de, V: Deserialize<'de>> Visitor<'de> for OrderedVisitor<V> {
            type Value = OrderedStringMap<V>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a JSON object map")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
                let mut out = OrderedStringMap::new();
                while let Some((k, v)) = access.next_entry::<String, V>()? {
                    out.insert_in_place(k, v);
                }
                Ok(out)
            }
        }

        deserializer.deserialize_map(OrderedVisitor(std::marker::PhantomData))
    }
}

const fn channel_state_v1() -> u32 {
    1
}

/// Persisted state of one single-owner private chat channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelState {
    #[serde(default = "channel_state_v1")]
    pub version: u32,
    pub focus: Option<TaskRef>,
    pub focus_at: Option<i64>,
    #[serde(default)]
    pub focus_title: Option<String>,
    pub pending_project_id: Option<String>,
    pub runner_override: Option<ModelTarget>,
    #[serde(default)]
    pub runner_overrides_by_node: BTreeMap<String, ModelTarget>,
    #[serde(default)]
    pub review_overrides_by_node: BTreeMap<String, ModelTarget>,
    #[serde(default)]
    pub task_list: Vec<TaskRef>,
    #[serde(default)]
    pub project_list: Vec<String>,
    #[serde(default)]
    pub messages: OrderedStringMap<MessageRef>,
    #[serde(default)]
    pub seen: OrderedStringMap<i64>,
    #[serde(default)]
    pub tracked: OrderedStringMap<i64>,
}

pub fn empty_channel_state() -> ChannelState {
    ChannelState {
        version: 1,
        focus: None,
        focus_at: None,
        focus_title: None,
        pending_project_id: None,
        runner_override: None,
        runner_overrides_by_node: BTreeMap::new(),
        review_overrides_by_node: BTreeMap::new(),
        task_list: Vec::new(),
        project_list: Vec::new(),
        messages: OrderedStringMap::new(),
        seen: OrderedStringMap::new(),
        tracked: OrderedStringMap::new(),
    }
}

pub fn normalize_task_ref_node_id(node_id: Option<&str>) -> &str {
    match node_id {
        Some(n) if !n.is_empty() && n != "local" => n,
        _ => "local",
    }
}

pub fn same_task_ref(a: Option<&TaskRef>, b: Option<&TaskRef>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => {
            normalize_task_ref_node_id(a.node_id.as_deref())
                == normalize_task_ref_node_id(b.node_id.as_deref())
                && a.root == b.root
                && a.task_id == b.task_id
        }
        _ => false,
    }
}

pub fn task_key(ref_item: &TaskRef) -> String {
    let node = normalize_task_ref_node_id(ref_item.node_id.as_deref());
    if node == "local" {
        format!("{}\0{}", ref_item.root, ref_item.task_id)
    } else {
        format!("{node}\0{}\0{}", ref_item.root, ref_item.task_id)
    }
}

fn clone_normalized_task_ref(ref_item: &TaskRef) -> TaskRef {
    let node = normalize_task_ref_node_id(ref_item.node_id.as_deref());
    TaskRef {
        root: ref_item.root.clone(),
        task_id: ref_item.task_id.clone(),
        node_id: (node != "local").then(|| node.to_string()),
    }
}

fn parse_harness_id(raw: &str) -> Option<HarnessId> {
    let trimmed = raw.trim();
    HARNESS_IDS.iter().copied().find(|h| h.as_str() == trimmed)
}

fn parse_reasoning_effort(raw: &str) -> Option<ReasoningEffort> {
    serde_json::from_value(Value::String(raw.to_string())).ok()
}

fn parse_model_target_value(val: &Value) -> Option<ModelTarget> {
    let obj = val.as_object()?;
    let harness = parse_harness_id(obj.get("harness")?.as_str()?)?;
    let model = obj.get("model")?.as_str()?.trim();
    if model.is_empty() {
        return None;
    }
    let reasoning_effort = match obj.get("reasoningEffort") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => parse_reasoning_effort(s),
        _ => return None,
    };
    Some(ModelTarget {
        harness,
        model: model.to_string(),
        reasoning_effort,
    })
}

fn parse_task_ref_value(val: &Value) -> Option<TaskRef> {
    let obj = val.as_object()?;
    let root = obj.get("root")?.as_str()?.to_string();
    let task_id = obj.get("taskId")?.as_str()?.to_string();
    let node_id = match obj.get("nodeId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let n = normalize_task_ref_node_id(Some(s.as_str()));
            (n != "local").then(|| n.to_string())
        }
        _ => return None,
    };
    Some(TaskRef {
        root,
        task_id,
        node_id,
    })
}

fn parse_outbound_kind(raw: &str) -> Option<OutboundKind> {
    match raw {
        "ack" => Some(OutboundKind::Ack),
        "result" => Some(OutboundKind::Result),
        "elicitation" => Some(OutboundKind::Elicitation),
        "attention" => Some(OutboundKind::Attention),
        "info" => Some(OutboundKind::Info),
        _ => None,
    }
}

fn parse_message_ref_value(val: &Value) -> Option<MessageRef> {
    let task_ref = parse_task_ref_value(val)?;
    let obj = val.as_object()?;
    let kind = parse_outbound_kind(obj.get("kind")?.as_str()?)?;
    let run_id = obj
        .get("runId")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let elicitation_id = obj
        .get("elicitationId")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    Some(MessageRef {
        root: task_ref.root,
        task_id: task_ref.task_id,
        node_id: task_ref.node_id,
        kind,
        run_id,
        elicitation_id,
    })
}

fn parse_finite_i64(val: &Value) -> Option<i64> {
    if let Some(n) = val.as_i64() {
        return Some(n);
    }
    if let Some(n) = val.as_u64() {
        return i64::try_from(n).ok();
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
    {
        return Some(f as i64);
    }
    None
}

/// Fault-tolerant parser matching `parseChannelState` in `channel_store.ts`.
pub fn parse_channel_state(raw: &Value) -> ChannelState {
    let Some(obj) = raw.as_object() else {
        return empty_channel_state();
    };
    if obj.get("version").and_then(Value::as_u64) != Some(1) {
        return empty_channel_state();
    }

    let parsed_focus = obj.get("focus").and_then(parse_task_ref_value);
    let legacy_override = obj.get("runnerOverride").and_then(parse_model_target_value);

    let mut overrides_by_node = BTreeMap::new();
    let has_per_node_map = obj
        .get("runnerOverridesByNode")
        .and_then(Value::as_object)
        .is_some();
    if let Some(map) = obj.get("runnerOverridesByNode").and_then(Value::as_object) {
        for (node_id, target) in map {
            let trimmed = node_id.trim();
            if !trimmed.is_empty()
                && let Some(parsed) = parse_model_target_value(target)
            {
                overrides_by_node.insert(
                    normalize_task_ref_node_id(Some(trimmed)).to_string(),
                    parsed,
                );
            }
        }
    }
    if let Some(legacy) = legacy_override
        && !has_per_node_map
    {
        let migration_node =
            normalize_task_ref_node_id(parsed_focus.as_ref().and_then(|f| f.node_id.as_deref()))
                .to_string();
        overrides_by_node.insert(migration_node, legacy);
    }

    let mut review_overrides_by_node = BTreeMap::new();
    if let Some(map) = obj.get("reviewOverridesByNode").and_then(Value::as_object) {
        for (node_id, target) in map {
            let trimmed = node_id.trim();
            if !trimmed.is_empty()
                && let Some(parsed) = parse_model_target_value(target)
            {
                review_overrides_by_node.insert(
                    normalize_task_ref_node_id(Some(trimmed)).to_string(),
                    parsed,
                );
            }
        }
    }

    let task_list = obj
        .get("taskList")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(parse_task_ref_value)
                .take(50)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let project_list = obj
        .get("projectList")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .take(100)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let mut messages = OrderedStringMap::new();
    if let Some(map) = obj.get("messages").and_then(Value::as_object) {
        for (k, v) in map {
            if let Some(mref) = parse_message_ref_value(v) {
                messages.insert_in_place(k.clone(), mref);
            }
        }
    }

    let mut seen = OrderedStringMap::new();
    if let Some(map) = obj.get("seen").and_then(Value::as_object) {
        for (k, v) in map {
            if let Some(ts) = parse_finite_i64(v) {
                seen.insert_in_place(k.clone(), ts);
            }
        }
    }

    let mut tracked = OrderedStringMap::new();
    if let Some(map) = obj.get("tracked").and_then(Value::as_object) {
        for (k, v) in map {
            if let Some(ts) = parse_finite_i64(v) {
                tracked.insert_in_place(k.clone(), ts);
            }
        }
    }

    let focus_title = obj
        .get("focusTitle")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let pending_project_id = obj
        .get("pendingProjectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let runner_override = overrides_by_node.get("local").cloned();

    ChannelState {
        version: 1,
        focus: parsed_focus,
        focus_at: obj.get("focusAt").and_then(parse_finite_i64),
        focus_title,
        pending_project_id,
        runner_override,
        runner_overrides_by_node: overrides_by_node,
        review_overrides_by_node,
        task_list,
        project_list,
        messages,
        seen,
        tracked,
    }
}

struct ChannelStoreInner {
    file_path: Option<PathBuf>,
    state: ChannelState,
}

/// Thread-safe persistent channel state store.
///
/// Writes are synchronous and atomic (`0o600`); a corrupt or missing file starts empty.
#[derive(Clone)]
pub struct ChannelStore {
    inner: Arc<Mutex<ChannelStoreInner>>,
}

impl ChannelStore {
    pub fn open(file_path: Option<PathBuf>) -> Self {
        let state = file_path
            .as_deref()
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .map(|val| parse_channel_state(&val))
            .unwrap_or_else(empty_channel_state);

        Self {
            inner: Arc::new(Mutex::new(ChannelStoreInner { file_path, state })),
        }
    }

    pub fn in_memory() -> Self {
        Self::open(None)
    }

    pub fn from_path(path: impl AsRef<Path>) -> Self {
        Self::open(Some(path.as_ref().to_path_buf()))
    }

    pub fn state_snapshot(&self) -> ChannelState {
        self.inner
            .lock()
            .expect("channel store mutex poisoned")
            .state
            .clone()
    }

    pub fn with_state_mut<R>(&self, f: impl FnOnce(&mut ChannelState) -> R) -> R {
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        f(&mut guard.state)
    }

    /// Returns `false` when the event id was already handled within the dedup window.
    pub fn mark_seen(&self, event_id: &str, now_ms: Option<i64>) -> bool {
        let now = now_ms.unwrap_or_else(now_millis);
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        guard
            .state
            .seen
            .retain_from_front_while_not(|_, &at| now - at >= SEEN_TTL_MS);
        if guard.state.seen.contains_key(event_id) {
            return false;
        }
        guard.state.seen.insert_in_place(event_id.to_string(), now);
        guard.state.seen.trim_oldest(MAX_SEEN);
        true
    }

    pub fn set_focus(
        &self,
        ref_item: Option<&TaskRef>,
        now_ms: Option<i64>,
        title: Option<Option<&str>>,
    ) {
        let now = now_ms.unwrap_or_else(now_millis);
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        let same = same_task_ref(guard.state.focus.as_ref(), ref_item);
        guard.state.focus = ref_item.map(clone_normalized_task_ref);
        guard.state.focus_at = ref_item.map(|_| now);
        if ref_item.is_none() {
            guard.state.focus_title = None;
        } else if let Some(explicit) = title {
            guard.state.focus_title = explicit
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
        } else if !same {
            guard.state.focus_title = None;
        }
        if let Some(r) = ref_item {
            guard.state.pending_project_id = None;
            let key = task_key(r);
            guard.state.tracked.insert_at_tail(key, now);
            guard.state.tracked.trim_oldest(MAX_TRACKED);
        }
    }

    pub fn set_focus_title(&self, ref_item: &TaskRef, title: Option<&str>) {
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        if same_task_ref(guard.state.focus.as_ref(), Some(ref_item)) {
            guard.state.focus_title = title
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
        }
    }

    pub fn set_pending_project(&self, project_id: Option<&str>) {
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        guard.state.pending_project_id = project_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if guard.state.pending_project_id.is_some() {
            guard.state.focus = None;
            guard.state.focus_at = None;
            guard.state.focus_title = None;
        }
    }

    pub fn set_runner_override(&self, target: Option<&ModelTarget>, node_id: Option<&str>) {
        let norm_node = normalize_task_ref_node_id(node_id).to_string();
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        if let Some(t) = target {
            guard
                .state
                .runner_overrides_by_node
                .insert(norm_node.clone(), t.clone());
        } else {
            guard.state.runner_overrides_by_node.remove(&norm_node);
        }
        if norm_node == "local" {
            guard.state.runner_override = target.cloned();
        }
    }

    pub fn get_runner_override(&self, node_id: Option<&str>) -> Option<ModelTarget> {
        let norm_node = normalize_task_ref_node_id(node_id);
        let guard = self.inner.lock().expect("channel store mutex poisoned");
        if let Some(found) = guard.state.runner_overrides_by_node.get(norm_node) {
            return Some(found.clone());
        }
        if norm_node == "local" {
            return guard.state.runner_override.clone();
        }
        None
    }

    pub fn set_review_override(&self, target: Option<&ModelTarget>, node_id: Option<&str>) {
        let norm_node = normalize_task_ref_node_id(node_id).to_string();
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        if let Some(t) = target {
            guard
                .state
                .review_overrides_by_node
                .insert(norm_node, t.clone());
        } else {
            guard.state.review_overrides_by_node.remove(&norm_node);
        }
    }

    pub fn get_review_override(&self, node_id: Option<&str>) -> Option<ModelTarget> {
        let norm_node = normalize_task_ref_node_id(node_id);
        let guard = self.inner.lock().expect("channel store mutex poisoned");
        guard.state.review_overrides_by_node.get(norm_node).cloned()
    }

    pub fn set_task_list(&self, list: Vec<TaskRef>) {
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        guard.state.task_list = list
            .iter()
            .take(50)
            .map(clone_normalized_task_ref)
            .collect();
    }

    pub fn set_project_list(&self, list: Vec<String>) {
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        guard.state.project_list = list.into_iter().take(100).collect();
    }

    pub fn track(&self, ref_item: &TaskRef, now_ms: Option<i64>) {
        let now = now_ms.unwrap_or_else(now_millis);
        let key = task_key(ref_item);
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        guard.state.tracked.insert_at_tail(key, now);
        guard.state.tracked.trim_oldest(MAX_TRACKED);
    }

    pub fn is_tracked(&self, ref_item: &TaskRef) -> bool {
        let key = task_key(ref_item);
        let guard = self.inner.lock().expect("channel store mutex poisoned");
        guard.state.tracked.contains_key(&key)
    }

    pub fn record_message(&self, message_id: &str, ref_item: MessageRef) {
        let mut guard = self.inner.lock().expect("channel store mutex poisoned");
        guard
            .state
            .messages
            .insert_in_place(message_id.to_string(), ref_item);
        guard.state.messages.trim_oldest(MAX_MESSAGES);
    }

    pub fn lookup_message(&self, message_id: &str) -> Option<MessageRef> {
        let guard = self.inner.lock().expect("channel store mutex poisoned");
        guard.state.messages.get(message_id).cloned()
    }

    pub fn save(&self) {
        let guard = self.inner.lock().expect("channel store mutex poisoned");
        let Some(file_path) = guard.file_path.as_deref() else {
            return;
        };
        if let Some(parent) = file_path.parent() {
            let _ = create_dir_all_with_mode(parent, 0o700);
        }
        if let Err(err) = atomic_write_json(
            file_path,
            &guard.state,
            AtomicWriteOptions::with_mode(0o600),
        ) {
            tracing::warn!("[mangosteen] 消息渠道状态保存失败: {err}");
        }
    }
}
