//! Interactive elicitation broker for pending ACP/Codex/MCP form & URL questions,
//! JSON Schema -> `ElicitationField` parsing, hibernation eligibility, and recently-resolved ledger.
//!
//! Mirrors `src/hub/elicitation_broker.ts`.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_core::elicitation::{
    parse_recommended_label, parse_safe_http_url, validate_elicitation_response_content,
};
use mgs_core::fs::canonical_root;
use mgs_protocol::{
    AgentAction, ElicitationAction, ElicitationField, ElicitationFieldKind, ElicitationMode,
    ElicitationOption, ElicitationResponsePayload, ElicitationSource, ElicitationValue,
    MangosteenError, MangosteenErrorCode, MangosteenResult, PendingElicitationItem,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::oneshot;
use uuid::Uuid;

const MAX_RECENTLY_RESOLVED: usize = 200;
const RECENTLY_RESOLVED_TTL_MS: i64 = 24 * 60 * 60 * 1000;

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct ElicitationRunContext {
    pub run_id: String,
    pub root: String,
    pub task_id: String,
    pub action: AgentAction,
    pub harness: String,
}

pub type OnElicitationCreatedFn = Box<dyn FnOnce(&str) + Send>;

#[derive(Default)]
pub struct ElicitationRequestInput {
    pub tool_call_id: Option<String>,
    pub mode: Option<ElicitationMode>,
    pub source: Option<ElicitationSource>,
    pub url: Option<String>,
    pub server_name: Option<String>,
    pub message: String,
    /// Pre-parsed structured fields (lossless path for AGY ask_question & Codex requestUserInput).
    pub fields: Option<Vec<ElicitationField>>,
    /// Standard JSON Schema payload (ACP `elicitation/create` / MCP form elicitation).
    pub requested_schema: Option<Map<String, Value>>,
    /// Synchronously invoked with the allocated elicitationId once registered as pending.
    pub on_created: Option<OnElicitationCreatedFn>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationResolveSource {
    Human,
    RunCleanup,
    ServerResolved,
    SupersededBySteer,
    Timeout,
}

/// Only non-sensitive, non-MCP structured form questions can safely hibernate into
/// `TaskMessage.questions` for later text-turn resumption.
pub fn is_elicitation_hibernatable(item: &PendingElicitationItem) -> bool {
    if item.mode != Some(ElicitationMode::Form) {
        return false;
    }
    if item.source == Some(ElicitationSource::CodexMcpElicitation) {
        return false;
    }
    if item
        .server_name
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return false;
    }
    if item.fields.is_empty() {
        return false;
    }
    if item.fields.iter().any(|f| f.secret == Some(true)) {
        return false;
    }
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationResolvedPayload {
    pub elicitation_id: String,
    pub run_id: String,
    pub root: String,
    pub task_id: String,
    pub action: ElicitationAction,
    pub source: ElicitationResolveSource,
    pub waiting_count: usize,
    pub resolved_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentlyResolvedElicitation {
    pub elicitation_id: String,
    pub run_id: String,
    pub root: String,
    pub task_id: String,
    pub message: String,
    pub action: ElicitationAction,
    pub source: ElicitationResolveSource,
    pub resolved_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ElicitationLookupResult {
    Pending(PendingElicitationItem),
    Resolved(RecentlyResolvedElicitation),
    NotFound,
}

pub type OnPendingCountChangedFn = Arc<dyn Fn(&str, usize, usize) + Send + Sync>;
pub type OnRequestedFn = Arc<dyn Fn(&PendingElicitationItem, usize) + Send + Sync>;
pub type OnResolvedFn = Arc<dyn Fn(&ElicitationResolvedPayload) + Send + Sync>;

#[derive(Clone, Default)]
pub struct ElicitationBrokerCallbacks {
    pub on_pending_count_changed: Option<OnPendingCountChangedFn>,
    pub on_requested: Option<OnRequestedFn>,
    pub on_resolved: Option<OnResolvedFn>,
}

fn parse_option_list(
    raw_list: Option<&Value>,
    enum_names: Option<&Value>,
) -> Vec<ElicitationOption> {
    let Some(arr) = raw_list.and_then(Value::as_array) else {
        return Vec::new();
    };
    let names_arr = enum_names.and_then(Value::as_array);
    let mut options = Vec::new();
    for (i, raw) in arr.iter().enumerate() {
        if let Some(s) = raw.as_str() {
            let named = names_arr
                .and_then(|a| a.get(i))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .unwrap_or(s);
            let parsed = parse_recommended_label(named);
            let label = if parsed.label.is_empty() {
                s.to_string()
            } else {
                parsed.label
            };
            options.push(ElicitationOption {
                value: s.to_string(),
                label,
                description: None,
                recommended: parsed.recommended.then_some(true),
            });
            continue;
        }
        let Some(rec) = raw.as_object() else {
            continue;
        };
        let value = match rec.get("const") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::Bool(b)) => b.to_string(),
            _ => rec
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        };
        if value.is_empty() {
            continue;
        }
        let raw_label = rec
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                rec.get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or(&value);
        let parsed = parse_recommended_label(raw_label);
        let description = rec
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let label = if parsed.label.is_empty() {
            value.clone()
        } else {
            parsed.label
        };
        options.push(ElicitationOption {
            value,
            label,
            description,
            recommended: parsed.recommended.then_some(true),
        });
    }
    options
}

fn parse_non_neg_int(raw: Option<&Value>) -> Option<u64> {
    let val = raw?;
    if let Some(u) = val.as_u64() {
        return Some(u);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
        && f >= 0.0
        && f.fract() == 0.0
    {
        return Some(f as u64);
    }
    None
}

fn is_valid_empty_form_schema(schema: Option<&Map<String, Value>>) -> bool {
    let Some(schema) = schema else {
        return false;
    };
    if let Some(t) = schema.get("type")
        && t.as_str() != Some("object")
    {
        return false;
    }
    match schema.get("properties") {
        None => true,
        Some(Value::Object(map)) => map.is_empty(),
        Some(_) => false,
    }
}

/// Parses ACP `elicitation/create` / MCP form JSON Schema (`requestedSchema`) into unified
/// `ElicitationField` entries. Folds optional `${key}_custom` plain-string companions only
/// when the parent select field itself is NOT required.
pub fn parse_elicitation_schema(schema: &Map<String, Value>) -> Vec<ElicitationField> {
    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return Vec::new();
    };
    let required_set: HashSet<String> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect()
        })
        .unwrap_or_default();

    let mut consumed_custom_keys: HashSet<String> = HashSet::new();
    for (key, raw_prop) in props {
        if required_set.contains(key) {
            continue;
        }
        let Some(prop) = raw_prop.as_object() else {
            continue;
        };
        let prop_type = prop.get("type").and_then(Value::as_str);
        let has_select_options = (prop_type == Some("string")
            && (prop.get("oneOf").is_some_and(Value::is_array)
                || prop.get("enum").is_some_and(Value::is_array)))
            || (prop_type == Some("array")
                && prop
                    .get("items")
                    .and_then(Value::as_object)
                    .is_some_and(|items| {
                        items.get("anyOf").is_some_and(Value::is_array)
                            || items.get("oneOf").is_some_and(Value::is_array)
                            || items.get("enum").is_some_and(Value::is_array)
                    }));
        if !has_select_options {
            continue;
        }
        let custom_key = format!("{key}_custom");
        if required_set.contains(&custom_key) {
            continue;
        }
        if let Some(custom_obj) = props.get(&custom_key).and_then(Value::as_object) {
            let is_plain_custom_string = custom_obj.get("type").and_then(Value::as_str)
                == Some("string")
                && !custom_obj.get("enum").is_some_and(Value::is_array)
                && !custom_obj.get("oneOf").is_some_and(Value::is_array)
                && custom_obj.get("format").is_none()
                && custom_obj.get("minLength").is_none()
                && custom_obj.get("maxLength").is_none()
                && custom_obj.get("writeOnly").and_then(Value::as_bool) != Some(true)
                && custom_obj.get("x-secret").and_then(Value::as_bool) != Some(true);
            if is_plain_custom_string {
                consumed_custom_keys.insert(custom_key);
            }
        }
    }

    let mut fields = Vec::new();
    for (key, raw_prop) in props {
        if consumed_custom_keys.contains(key) {
            continue;
        }
        let Some(prop) = raw_prop.as_object() else {
            continue;
        };
        let title = prop
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(key)
            .to_string();
        let description = prop
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let header = prop
            .get("x-header")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let required = required_set.contains(key);

        let custom_key = format!("{key}_custom");
        let custom_prop = consumed_custom_keys
            .contains(&custom_key)
            .then(|| props.get(&custom_key).and_then(Value::as_object))
            .flatten();
        let custom_placeholder = custom_prop
            .and_then(|cp| cp.get("description"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        match prop.get("type").and_then(Value::as_str) {
            Some("string") => {
                let options = if prop.get("oneOf").is_some_and(Value::is_array) {
                    parse_option_list(prop.get("oneOf"), None)
                } else if prop.get("enum").is_some_and(Value::is_array) {
                    parse_option_list(prop.get("enum"), prop.get("enumNames"))
                } else {
                    Vec::new()
                };
                let secret = prop.get("writeOnly").and_then(Value::as_bool) == Some(true)
                    || prop.get("x-secret").and_then(Value::as_bool) == Some(true);
                let format = prop
                    .get("format")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let min_length = parse_non_neg_int(prop.get("minLength"));
                let max_length = parse_non_neg_int(prop.get("maxLength"));
                let default_value = prop
                    .get("default")
                    .and_then(Value::as_str)
                    .map(|s| ElicitationValue::String(s.to_string()));

                if !options.is_empty() {
                    fields.push(ElicitationField {
                        key: key.clone(),
                        kind: ElicitationFieldKind::SingleSelect,
                        header,
                        title,
                        description,
                        required,
                        secret: secret.then_some(true),
                        options: Some(options),
                        default_value,
                        custom_field_key: custom_prop.map(|_| custom_key),
                        custom_placeholder,
                        custom_replaces_selection: custom_prop.map(|_| true),
                        format: None,
                        min_length: None,
                        max_length: None,
                        min_items: None,
                        max_items: None,
                        minimum: None,
                        maximum: None,
                        integer: None,
                    });
                } else {
                    fields.push(ElicitationField {
                        key: key.clone(),
                        kind: ElicitationFieldKind::Text,
                        header,
                        title,
                        description,
                        required,
                        secret: secret.then_some(true),
                        options: None,
                        default_value,
                        custom_field_key: None,
                        custom_placeholder: None,
                        custom_replaces_selection: None,
                        format,
                        min_length,
                        max_length,
                        min_items: None,
                        max_items: None,
                        minimum: None,
                        maximum: None,
                        integer: None,
                    });
                }
            }
            Some("array") => {
                if let Some(items) = prop.get("items").and_then(Value::as_object) {
                    let options = if items.get("anyOf").is_some_and(Value::is_array) {
                        parse_option_list(items.get("anyOf"), None)
                    } else if items.get("oneOf").is_some_and(Value::is_array) {
                        parse_option_list(items.get("oneOf"), None)
                    } else if items.get("enum").is_some_and(Value::is_array) {
                        parse_option_list(items.get("enum"), None)
                    } else {
                        Vec::new()
                    };
                    if !options.is_empty() {
                        let secret = prop.get("writeOnly").and_then(Value::as_bool) == Some(true)
                            || prop.get("x-secret").and_then(Value::as_bool) == Some(true)
                            || items.get("writeOnly").and_then(Value::as_bool) == Some(true)
                            || items.get("x-secret").and_then(Value::as_bool) == Some(true);
                        let default_value =
                            prop.get("default").and_then(Value::as_array).map(|arr| {
                                ElicitationValue::StringArray(
                                    arr.iter()
                                        .filter_map(|v| v.as_str().map(ToString::to_string))
                                        .collect(),
                                )
                            });
                        let min_items = parse_non_neg_int(prop.get("minItems"));
                        let max_items = parse_non_neg_int(prop.get("maxItems"));
                        fields.push(ElicitationField {
                            key: key.clone(),
                            kind: ElicitationFieldKind::MultiSelect,
                            header,
                            title,
                            description,
                            required,
                            secret: secret.then_some(true),
                            options: Some(options),
                            default_value,
                            custom_field_key: custom_prop.map(|_| custom_key),
                            custom_placeholder,
                            custom_replaces_selection: custom_prop.map(|_| true),
                            format: None,
                            min_length: None,
                            max_length: None,
                            min_items,
                            max_items,
                            minimum: None,
                            maximum: None,
                            integer: None,
                        });
                    }
                }
            }
            Some(num_type @ ("number" | "integer")) => {
                let is_int = num_type == "integer";
                let default_value = prop.get("default").and_then(|v| {
                    if is_int {
                        v.as_i64()
                            .map(ElicitationValue::Int)
                            .or_else(|| v.as_f64().map(ElicitationValue::Number))
                    } else {
                        v.as_f64().map(ElicitationValue::Number)
                    }
                });
                fields.push(ElicitationField {
                    key: key.clone(),
                    kind: ElicitationFieldKind::Number,
                    header,
                    title,
                    description,
                    required,
                    secret: None,
                    options: None,
                    default_value,
                    custom_field_key: None,
                    custom_placeholder: None,
                    custom_replaces_selection: None,
                    format: None,
                    min_length: None,
                    max_length: None,
                    min_items: None,
                    max_items: None,
                    minimum: prop.get("minimum").and_then(Value::as_f64),
                    maximum: prop.get("maximum").and_then(Value::as_f64),
                    integer: Some(is_int),
                });
            }
            Some("boolean") => {
                let default_value = prop
                    .get("default")
                    .and_then(Value::as_bool)
                    .map(ElicitationValue::Bool);
                fields.push(ElicitationField {
                    key: key.clone(),
                    kind: ElicitationFieldKind::Boolean,
                    header,
                    title,
                    description,
                    required,
                    secret: None,
                    options: None,
                    default_value,
                    custom_field_key: None,
                    custom_placeholder: None,
                    custom_replaces_selection: None,
                    format: None,
                    min_length: None,
                    max_length: None,
                    min_items: None,
                    max_items: None,
                    minimum: None,
                    maximum: None,
                    integer: None,
                });
            }
            _ => {}
        }
    }

    fields
}

struct PendingEntry {
    seq: u64,
    item: PendingElicitationItem,
    tx: oneshot::Sender<ElicitationResponsePayload>,
}

struct BrokerState {
    run_contexts: HashMap<String, ElicitationRunContext>,
    pending_by_id: HashMap<String, PendingEntry>,
    pending_count_by_run: HashMap<String, usize>,
    recently_resolved_order: VecDeque<String>,
    recently_resolved: HashMap<String, RecentlyResolvedElicitation>,
    next_seq: u64,
}

impl BrokerState {
    fn record_resolved(
        &mut self,
        item: &PendingElicitationItem,
        action: ElicitationAction,
        source: ElicitationResolveSource,
        resolved_at: i64,
        resolved_by: Option<String>,
    ) {
        let cutoff = resolved_at - RECENTLY_RESOLVED_TTL_MS;
        self.recently_resolved
            .retain(|_, rec| rec.resolved_at >= cutoff);
        self.recently_resolved_order
            .retain(|id| self.recently_resolved.contains_key(id));

        if self
            .recently_resolved
            .remove(&item.elicitation_id)
            .is_some()
        {
            self.recently_resolved_order
                .retain(|id| id != &item.elicitation_id);
        }
        self.recently_resolved_order
            .push_back(item.elicitation_id.clone());
        self.recently_resolved.insert(
            item.elicitation_id.clone(),
            RecentlyResolvedElicitation {
                elicitation_id: item.elicitation_id.clone(),
                run_id: item.run_id.clone(),
                root: item.root.clone(),
                task_id: item.task_id.clone(),
                message: item.message.clone(),
                action,
                source,
                resolved_at,
                resolved_by,
            },
        );
        while self.recently_resolved.len() > MAX_RECENTLY_RESOLVED {
            if let Some(oldest) = self.recently_resolved_order.pop_front() {
                self.recently_resolved.remove(&oldest);
            } else {
                break;
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolveElicitationInput {
    pub run_id: String,
    pub elicitation_id: String,
    pub root: Option<String>,
    pub response: ElicitationResponsePayload,
    pub resolved_by: Option<String>,
}

/// Manages pending ACP/Codex/MCP interactive elicitations for active runs.
#[derive(Clone)]
pub struct ElicitationBroker {
    callbacks: ElicitationBrokerCallbacks,
    state: Arc<Mutex<BrokerState>>,
}

impl Default for ElicitationBroker {
    fn default() -> Self {
        Self::new(ElicitationBrokerCallbacks::default())
    }
}

fn canonicalize_or_raw(raw: &str) -> String {
    canonical_root(Path::new(raw))
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| raw.to_string())
}

impl ElicitationBroker {
    pub fn new(callbacks: ElicitationBrokerCallbacks) -> Self {
        Self {
            callbacks,
            state: Arc::new(Mutex::new(BrokerState {
                run_contexts: HashMap::new(),
                pending_by_id: HashMap::new(),
                pending_count_by_run: HashMap::new(),
                recently_resolved_order: VecDeque::new(),
                recently_resolved: HashMap::new(),
                next_seq: 0,
            })),
        }
    }

    pub fn register_run(&self, mut ctx: ElicitationRunContext) {
        ctx.root = canonicalize_or_raw(&ctx.root);
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .run_contexts
            .insert(ctx.run_id.clone(), ctx);
    }

    pub fn get_waiting_count(&self, run_id: &str) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_count_by_run
            .get(run_id)
            .copied()
            .unwrap_or(0)
    }

    pub fn get_status(&self, elicitation_id: &str) -> ElicitationLookupResult {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.pending_by_id.get(elicitation_id) {
            return ElicitationLookupResult::Pending(entry.item.clone());
        }
        if let Some(resolved) = guard.recently_resolved.get(elicitation_id).cloned() {
            if now_millis() - resolved.resolved_at > RECENTLY_RESOLVED_TTL_MS {
                guard.recently_resolved.remove(elicitation_id);
                guard
                    .recently_resolved_order
                    .retain(|id| id != elicitation_id);
                return ElicitationLookupResult::NotFound;
            }
            return ElicitationLookupResult::Resolved(resolved);
        }
        ElicitationLookupResult::NotFound
    }

    pub fn list_pending(
        &self,
        root_filter: Option<&str>,
        run_id_filter: Option<&str>,
    ) -> Vec<PendingElicitationItem> {
        let normalized_root = root_filter.map(canonicalize_or_raw);
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries: Vec<(u64, PendingElicitationItem)> = guard
            .pending_by_id
            .values()
            .filter(|e| {
                if let Some(ref nr) = normalized_root
                    && &e.item.root != nr
                {
                    return false;
                }
                if let Some(rid) = run_id_filter
                    && e.item.run_id != rid
                {
                    return false;
                }
                true
            })
            .map(|e| (e.seq, e.item.clone()))
            .collect();
        entries.sort_by_key(|(seq, _)| *seq);
        entries.into_iter().map(|(_, item)| item).collect()
    }

    pub fn list_pending_for_run(&self, run_id: &str) -> Vec<PendingElicitationItem> {
        self.list_pending(None, Some(run_id))
    }

    pub fn request(
        &self,
        run_id: &str,
        mut input: ElicitationRequestInput,
    ) -> oneshot::Receiver<ElicitationResponsePayload> {
        let cancel_now = || {
            let (tx, rx) = oneshot::channel();
            let _ = tx.send(ElicitationResponsePayload {
                action: ElicitationAction::Cancel,
                content: None,
            });
            rx
        };

        let ctx = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.run_contexts.get(run_id).cloned()
        };
        let Some(ctx) = ctx else {
            return cancel_now();
        };

        let mode = match input.mode {
            Some(ElicitationMode::Url) => ElicitationMode::Url,
            _ => ElicitationMode::Form,
        };
        let safe_url = if mode == ElicitationMode::Url {
            parse_safe_http_url(input.url.as_deref())
        } else {
            None
        };
        let trimmed_message = input.message.trim().to_string();
        let has_explicit_fields = input.fields.is_some();
        let fields = if mode == ElicitationMode::Url {
            Vec::new()
        } else if let Some(explicit) = input.fields.take() {
            explicit
        } else if let Some(ref schema) = input.requested_schema {
            parse_elicitation_schema(schema)
        } else {
            Vec::new()
        };

        if mode == ElicitationMode::Url && safe_url.is_none() {
            return cancel_now();
        }
        if mode == ElicitationMode::Form && fields.is_empty() {
            let valid_empty = !trimmed_message.is_empty()
                && (has_explicit_fields
                    || is_valid_empty_form_schema(input.requested_schema.as_ref()));
            if !valid_empty {
                return cancel_now();
            }
        }

        let requested_at = now_millis();
        let uuid_short = &Uuid::new_v4().to_string()[..6];
        let elicitation_id = format!("ELI-{requested_at}-{uuid_short}");
        let fallback_message = if mode == ElicitationMode::Url {
            match input.server_name.as_deref() {
                Some(sn) if !sn.is_empty() => format!("{sn} 需要你完成网页授权"),
                _ => "需要你完成网页授权".to_string(),
            }
        } else {
            fields
                .first()
                .map(|f| f.title.clone())
                .unwrap_or_else(|| "请确认是否继续".to_string())
        };
        let item = PendingElicitationItem {
            elicitation_id: elicitation_id.clone(),
            run_id: run_id.to_string(),
            root: ctx.root,
            project_id: None,
            task_id: ctx.task_id,
            action: ctx.action,
            harness: ctx.harness,
            tool_call_id: input.tool_call_id,
            mode: Some(mode),
            source: input.source,
            url: safe_url,
            server_name: input.server_name,
            message: if trimmed_message.is_empty() {
                fallback_message
            } else {
                trimmed_message
            },
            fields,
            requested_at,
        };

        let (tx, rx) = oneshot::channel();
        let (prev_count, next_count) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let prev = guard.pending_count_by_run.get(run_id).copied().unwrap_or(0);
            let next = prev + 1;
            guard.pending_count_by_run.insert(run_id.to_string(), next);
            guard.next_seq += 1;
            let seq = guard.next_seq;
            guard.pending_by_id.insert(
                elicitation_id.clone(),
                PendingEntry {
                    seq,
                    item: item.clone(),
                    tx,
                },
            );
            (prev, next)
        };

        if let Some(on_created) = input.on_created {
            on_created(&elicitation_id);
        }
        if let Some(ref cb) = self.callbacks.on_pending_count_changed {
            cb(run_id, next_count, prev_count);
        }
        if let Some(ref cb) = self.callbacks.on_requested {
            cb(&item, next_count);
        }

        rx
    }

    pub fn cancel(&self, elicitation_id: &str, source: ElicitationResolveSource) -> bool {
        let (entry, prev_count, next_count, resolved_at) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = guard.pending_by_id.remove(elicitation_id) else {
                return false;
            };
            let prev = guard
                .pending_count_by_run
                .get(&entry.item.run_id)
                .copied()
                .unwrap_or(1);
            let next = prev.saturating_sub(1);
            if next == 0 {
                guard.pending_count_by_run.remove(&entry.item.run_id);
            } else {
                guard
                    .pending_count_by_run
                    .insert(entry.item.run_id.clone(), next);
            }
            let resolved_at = now_millis();
            guard.record_resolved(
                &entry.item,
                ElicitationAction::Cancel,
                source,
                resolved_at,
                None,
            );
            (entry, prev, next, resolved_at)
        };

        let _ = entry.tx.send(ElicitationResponsePayload {
            action: ElicitationAction::Cancel,
            content: None,
        });
        if let Some(ref cb) = self.callbacks.on_pending_count_changed {
            cb(&entry.item.run_id, next_count, prev_count);
        }
        if let Some(ref cb) = self.callbacks.on_resolved {
            cb(&ElicitationResolvedPayload {
                elicitation_id: entry.item.elicitation_id,
                run_id: entry.item.run_id,
                root: entry.item.root,
                task_id: entry.item.task_id,
                action: ElicitationAction::Cancel,
                source,
                waiting_count: next_count,
                resolved_at,
                resolved_by: None,
            });
        }
        true
    }

    pub fn resolve(
        &self,
        input: ResolveElicitationInput,
    ) -> MangosteenResult<ElicitationResolvedPayload> {
        let (entry, sanitized_response, prev_count, next_count, resolved_at, resolved_by) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(existing) = guard.pending_by_id.get(&input.elicitation_id) else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    "该交互提问已处理或已失效，请刷新当前状态",
                ));
            };
            if existing.item.run_id != input.run_id {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    "该交互提问已处理或已失效，请刷新当前状态",
                ));
            }
            if let Some(ref raw_root) = input.root {
                let canon = canonical_root(Path::new(raw_root))?;
                if canon.to_string_lossy() != existing.item.root {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "项目路径不匹配，无法提交该交互提问",
                    ));
                }
            }

            let sanitized = if input.response.action == ElicitationAction::Accept {
                if existing.item.mode == Some(ElicitationMode::Url) {
                    ElicitationResponsePayload {
                        action: ElicitationAction::Accept,
                        content: None,
                    }
                } else {
                    ElicitationResponsePayload {
                        action: ElicitationAction::Accept,
                        content: Some(input.response.content.unwrap_or_default()),
                    }
                }
            } else {
                ElicitationResponsePayload {
                    action: input.response.action,
                    content: None,
                }
            };

            if sanitized.action == ElicitationAction::Accept
                && existing.item.mode != Some(ElicitationMode::Url)
            {
                let empty_map = BTreeMap::new();
                let content_ref = sanitized.content.as_ref().unwrap_or(&empty_map);
                let validation =
                    validate_elicitation_response_content(&existing.item.fields, Some(content_ref));
                if !validation.ok {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        validation
                            .error
                            .unwrap_or_else(|| "表单回答不符合要求".to_string()),
                    ));
                }
            }

            let entry = guard
                .pending_by_id
                .remove(&input.elicitation_id)
                .expect("verified present");
            let prev = guard
                .pending_count_by_run
                .get(&entry.item.run_id)
                .copied()
                .unwrap_or(1);
            let next = prev.saturating_sub(1);
            if next == 0 {
                guard.pending_count_by_run.remove(&entry.item.run_id);
            } else {
                guard
                    .pending_count_by_run
                    .insert(entry.item.run_id.clone(), next);
            }
            let resolved_at = now_millis();
            let resolved_by = input.resolved_by.unwrap_or_else(|| "desktop".to_string());
            guard.record_resolved(
                &entry.item,
                sanitized.action,
                ElicitationResolveSource::Human,
                resolved_at,
                Some(resolved_by.clone()),
            );
            (entry, sanitized, prev, next, resolved_at, resolved_by)
        };

        let action = sanitized_response.action;
        let _ = entry.tx.send(sanitized_response);
        if let Some(ref cb) = self.callbacks.on_pending_count_changed {
            cb(&entry.item.run_id, next_count, prev_count);
        }

        let payload = ElicitationResolvedPayload {
            elicitation_id: entry.item.elicitation_id,
            run_id: entry.item.run_id,
            root: entry.item.root,
            task_id: entry.item.task_id,
            action,
            source: ElicitationResolveSource::Human,
            waiting_count: next_count,
            resolved_at,
            resolved_by: Some(resolved_by),
        };
        if let Some(ref cb) = self.callbacks.on_resolved {
            cb(&payload);
        }
        Ok(payload)
    }

    /// Cancels all currently pending elicitations for a run without unregistering the run context,
    /// returning the cancelled items in arrival order (used by TTL hibernation / expiry).
    pub fn cancel_run_pending(
        &self,
        run_id: &str,
        source: ElicitationResolveSource,
    ) -> Vec<PendingElicitationItem> {
        let (matching, prev_count, resolved_at) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = guard
                .pending_by_id
                .iter()
                .filter(|(_, e)| e.item.run_id == run_id)
                .map(|(id, _)| id.clone())
                .collect();
            let mut matching: Vec<PendingEntry> = ids
                .into_iter()
                .filter_map(|id| guard.pending_by_id.remove(&id))
                .collect();
            matching.sort_by_key(|e| e.seq);
            let prev = guard
                .pending_count_by_run
                .remove(run_id)
                .unwrap_or(matching.len());
            if matching.is_empty() {
                return Vec::new();
            }
            let resolved_at = now_millis();
            for entry in &matching {
                guard.record_resolved(
                    &entry.item,
                    ElicitationAction::Cancel,
                    source,
                    resolved_at,
                    None,
                );
            }
            (matching, prev, resolved_at)
        };

        if let Some(ref cb) = self.callbacks.on_pending_count_changed {
            cb(run_id, 0, prev_count);
        }

        let mut cancelled_items = Vec::with_capacity(matching.len());
        for entry in matching {
            let item = entry.item;
            let _ = entry.tx.send(ElicitationResponsePayload {
                action: ElicitationAction::Cancel,
                content: None,
            });
            if let Some(ref cb) = self.callbacks.on_resolved {
                cb(&ElicitationResolvedPayload {
                    elicitation_id: item.elicitation_id.clone(),
                    run_id: item.run_id.clone(),
                    root: item.root.clone(),
                    task_id: item.task_id.clone(),
                    action: ElicitationAction::Cancel,
                    source,
                    waiting_count: 0,
                    resolved_at,
                    resolved_by: None,
                });
            }
            cancelled_items.push(item);
        }
        cancelled_items
    }

    pub fn clear_run(&self, run_id: &str) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .run_contexts
            .remove(run_id);
        self.cancel_run_pending(run_id, ElicitationResolveSource::RunCleanup);
    }

    pub fn clear_all(&self) {
        let run_ids: Vec<String> = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut set: HashSet<String> = guard.run_contexts.keys().cloned().collect();
            for entry in guard.pending_by_id.values() {
                set.insert(entry.item.run_id.clone());
            }
            set.into_iter().collect()
        };
        for run_id in run_ids {
            self.clear_run(&run_id);
        }
    }
}
