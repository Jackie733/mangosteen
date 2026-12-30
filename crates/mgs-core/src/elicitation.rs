//! Elicitation schema normalization, response validation, recommended-option helpers,
//! safe URL checks, risk classification, and Q&A summary/prompt formatting.
//!
//! Mirrors `src/core/elicitation.ts` and re-exports `mgs_protocol::classify_elicitation_risk`.

use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

use mgs_git::util::truncate_utf8;
use mgs_protocol::{
    ElicitationAction, ElicitationField, ElicitationFieldKind, ElicitationOption,
    ElicitationResponsePayload, ElicitationValue, TaskMessage, TaskMessageRole,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

pub use mgs_protocol::{ElicitationRiskLevel, classify_elicitation_risk};

pub const MAX_PERSISTED_QUESTIONS: usize = 24;
pub const MAX_PERSISTED_QUESTION_OPTIONS: usize = 64;
/// Hard serialized JSON byte budget for `TaskMessage.questions` so oversized model metadata
/// can never exceed `MAX_TASK_BYTES`.
pub const MAX_PERSISTED_QUESTIONS_BYTES: usize = 256 * 1024;

const FORBIDDEN_FIELD_KEYS: &[&str] = &["__proto__", "constructor", "prototype"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationValidationResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field_errors: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRecommendedLabel {
    pub label: String,
    pub recommended: bool,
}

/// Finds the latest unanswered async question message in a task conversation.
/// Walks backward skipping `TaskMessageRole::System` messages, returning the first
/// non-system message only if it is `TaskMessageRole::Assistant` with non-empty `questions`.
pub fn find_pending_async_question_message(messages: &[TaskMessage]) -> Option<&TaskMessage> {
    for msg in messages.iter().rev() {
        if msg.role == TaskMessageRole::System {
            continue;
        }
        if msg.role == TaskMessageRole::Assistant
            && msg.questions.as_ref().is_some_and(|q| !q.is_empty())
        {
            return Some(msg);
        }
        return None;
    }
    None
}

fn is_forbidden_key(key: &str) -> bool {
    FORBIDDEN_FIELD_KEYS.contains(&key)
}

fn strip_persisted_control_chars(raw: &str) -> String {
    raw.chars()
        .filter(|&c| {
            let cp = c as u32;
            !(cp <= 0x08 || cp == 0x0b || cp == 0x0c || (0x0e..=0x1f).contains(&cp) || cp == 0x7f)
        })
        .collect()
}

fn sanitize_persisted_text(raw: &str, max_bytes: usize, allow_empty: bool) -> Option<String> {
    let stripped = strip_persisted_control_chars(raw);
    let (bounded, _) = truncate_utf8(&stripped, max_bytes);
    if !allow_empty && bounded.trim().is_empty() {
        return None;
    }
    Some(bounded)
}

fn normalize_single_field(
    raw: &ElicitationField,
    index: usize,
    used_keys: &mut HashSet<String>,
) -> Option<ElicitationField> {
    let title = sanitize_persisted_text(&raw.title, 2048, false)?;

    let mut key =
        sanitize_persisted_text(&raw.key, 128, false).unwrap_or_else(|| format!("q_{}", index + 1));
    if is_forbidden_key(&key) {
        key = format!("q_{}", index + 1);
    }
    if used_keys.contains(&key) {
        let (prefix, _) = truncate_utf8(&key, 116);
        let mut suffix = 2usize;
        let mut candidate = format!("{prefix}_{suffix}");
        while used_keys.contains(&candidate) {
            suffix += 1;
            candidate = format!("{prefix}_{suffix}");
        }
        key = candidate;
    }
    used_keys.insert(key.clone());

    let header = raw
        .header
        .as_deref()
        .and_then(|s| sanitize_persisted_text(s, 256, true));
    let description = raw
        .description
        .as_deref()
        .and_then(|s| sanitize_persisted_text(s, 2048, true));
    let custom_field_key = raw
        .custom_field_key
        .as_deref()
        .and_then(|s| sanitize_persisted_text(s, 160, false))
        .filter(|k| !is_forbidden_key(k));
    let custom_placeholder = raw
        .custom_placeholder
        .as_deref()
        .and_then(|s| sanitize_persisted_text(s, 512, true));
    let format = raw
        .format
        .as_deref()
        .and_then(|s| sanitize_persisted_text(s, 64, false));

    let minimum = raw.minimum.filter(|v| v.is_finite());
    let maximum = raw.maximum.filter(|v| v.is_finite());

    let mut kind = raw.kind;
    let mut options: Option<Vec<ElicitationOption>> = None;
    if let Some(raw_opts) = &raw.options {
        let mut cleaned_opts = Vec::new();
        for opt in raw_opts {
            if cleaned_opts.len() >= MAX_PERSISTED_QUESTION_OPTIONS {
                break;
            }
            let Some(value) = sanitize_persisted_text(&opt.value, 512, false) else {
                continue;
            };
            let label =
                sanitize_persisted_text(&opt.label, 512, false).unwrap_or_else(|| value.clone());
            let opt_desc = opt
                .description
                .as_deref()
                .and_then(|s| sanitize_persisted_text(s, 1024, true));
            cleaned_opts.push(ElicitationOption {
                value,
                label,
                description: opt_desc,
                recommended: (opt.recommended == Some(true)).then_some(true),
            });
        }
        if !cleaned_opts.is_empty() {
            options = Some(cleaned_opts);
        }
    }

    if matches!(
        kind,
        ElicitationFieldKind::SingleSelect | ElicitationFieldKind::MultiSelect
    ) && options.as_ref().is_none_or(Vec::is_empty)
    {
        kind = ElicitationFieldKind::Text;
    }

    let default_value = match &raw.default_value {
        Some(ElicitationValue::String(s)) => {
            sanitize_persisted_text(s, 512, true).map(ElicitationValue::String)
        }
        Some(ElicitationValue::Int(n)) => Some(ElicitationValue::Int(*n)),
        Some(ElicitationValue::Number(n)) if n.is_finite() => Some(ElicitationValue::Number(*n)),
        Some(ElicitationValue::Bool(b)) => Some(ElicitationValue::Bool(*b)),
        Some(ElicitationValue::StringArray(arr)) => {
            let cleaned: Vec<String> = arr
                .iter()
                .take(MAX_PERSISTED_QUESTION_OPTIONS)
                .filter_map(|item| sanitize_persisted_text(item, 512, false))
                .collect();
            (!cleaned.is_empty()).then_some(ElicitationValue::StringArray(cleaned))
        }
        _ => None,
    };

    let effective_custom_key = if matches!(
        kind,
        ElicitationFieldKind::SingleSelect | ElicitationFieldKind::MultiSelect
    ) {
        custom_field_key
    } else {
        None
    };

    let effective_placeholder = if effective_custom_key.is_some() {
        custom_placeholder
    } else {
        None
    };
    let effective_replaces = if effective_custom_key.is_some() {
        raw.custom_replaces_selection
    } else {
        None
    };

    Some(ElicitationField {
        key,
        kind,
        header,
        title,
        description,
        required: raw.required,
        options,
        default_value,
        custom_field_key: effective_custom_key,
        custom_placeholder: effective_placeholder,
        custom_replaces_selection: effective_replaces,
        secret: (raw.secret == Some(true)).then_some(true),
        format,
        min_length: raw.min_length,
        max_length: raw.max_length,
        min_items: raw.min_items,
        max_items: raw.max_items,
        minimum,
        maximum,
        integer: raw.integer,
    })
}

/// Normalizes structured `ElicitationField` slices for persistence on `TaskMessage.questions`,
/// enforcing the 24-question, 64-option, and 256 KiB JSON byte budgets plus control-char stripping.
pub fn normalize_persisted_questions(
    raw_fields: Option<&[ElicitationField]>,
) -> Vec<ElicitationField> {
    let Some(fields) = raw_fields else {
        return Vec::new();
    };
    if fields.is_empty() {
        return Vec::new();
    }

    let mut normalized = Vec::new();
    let mut used_keys = HashSet::new();
    let mut total_bytes: usize = 2; // "[]"

    for (i, raw) in fields.iter().enumerate() {
        if normalized.len() >= MAX_PERSISTED_QUESTIONS {
            break;
        }
        let Some(candidate) = normalize_single_field(raw, i, &mut used_keys) else {
            continue;
        };
        let Ok(serialized) = serde_json::to_string(&candidate) else {
            continue;
        };
        let candidate_bytes = serialized.len() + 1;
        if total_bytes + candidate_bytes > MAX_PERSISTED_QUESTIONS_BYTES {
            break;
        }
        total_bytes += candidate_bytes;
        normalized.push(candidate);
    }

    normalized
}

fn json_non_neg_int(val: Option<&Value>) -> Option<u64> {
    let v = val?;
    if let Some(u) = v.as_u64() {
        // JS Number.MAX_SAFE_INTEGER = 2^53 - 1
        return (u <= 9_007_199_254_740_991).then_some(u);
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
        && f >= 0.0
        && f.fract() == 0.0
        && f <= 9_007_199_254_740_991.0
    {
        return Some(f as u64);
    }
    None
}

/// Permissively normalizes raw untyped JSON model metadata into persisted `ElicitationField` entries,
/// ignoring malformed items/types without failing (exact parity with TS `normalizePersistedQuestions`).
pub fn normalize_persisted_questions_from_json(raw: &Value) -> Vec<ElicitationField> {
    let Some(arr) = raw.as_array() else {
        return Vec::new();
    };
    let mut normalized = Vec::new();
    let mut used_keys = HashSet::new();
    let mut total_bytes: usize = 2;

    for (i, item) in arr.iter().enumerate() {
        if normalized.len() >= MAX_PERSISTED_QUESTIONS {
            break;
        }
        let Some(obj) = item.as_object() else {
            continue;
        };
        let kind = match obj.get("kind").and_then(Value::as_str) {
            Some("single_select") => ElicitationFieldKind::SingleSelect,
            Some("multi_select") => ElicitationFieldKind::MultiSelect,
            Some("text") => ElicitationFieldKind::Text,
            Some("number") => ElicitationFieldKind::Number,
            Some("boolean") => ElicitationFieldKind::Boolean,
            _ => continue,
        };
        let Some(title) = obj
            .get("title")
            .and_then(Value::as_str)
            .and_then(|s| sanitize_persisted_text(s, 2048, false))
        else {
            continue;
        };

        let raw_options = obj.get("options").and_then(Value::as_array).map(|opts| {
            opts.iter()
                .filter_map(|o| {
                    let o_obj = o.as_object()?;
                    let value = o_obj.get("value").and_then(Value::as_str)?.to_string();
                    let label = o_obj
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or(&value)
                        .to_string();
                    let description = o_obj
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let recommended = o_obj.get("recommended").and_then(Value::as_bool);
                    Some(ElicitationOption {
                        value,
                        label,
                        description,
                        recommended,
                    })
                })
                .collect::<Vec<_>>()
        });

        let default_value = match obj.get("defaultValue") {
            Some(Value::String(s)) => Some(ElicitationValue::String(s.clone())),
            Some(Value::Number(n)) => {
                if let Some(iv) = n.as_i64() {
                    Some(ElicitationValue::Int(iv))
                } else {
                    n.as_f64()
                        .filter(|f| f.is_finite())
                        .map(ElicitationValue::Number)
                }
            }
            Some(Value::Bool(b)) => Some(ElicitationValue::Bool(*b)),
            Some(Value::Array(items)) => {
                let strings: Vec<String> = items
                    .iter()
                    .filter_map(|v| v.as_str().map(ToString::to_string))
                    .collect();
                Some(ElicitationValue::StringArray(strings))
            }
            _ => None,
        };

        let draft = ElicitationField {
            key: obj
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            kind,
            header: obj
                .get("header")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            title,
            description: obj
                .get("description")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            required: obj
                .get("required")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            options: raw_options,
            default_value,
            custom_field_key: obj
                .get("customFieldKey")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            custom_placeholder: obj
                .get("customPlaceholder")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            custom_replaces_selection: obj.get("customReplacesSelection").and_then(Value::as_bool),
            secret: obj.get("secret").and_then(Value::as_bool),
            format: obj
                .get("format")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            min_length: json_non_neg_int(obj.get("minLength")),
            max_length: json_non_neg_int(obj.get("maxLength")),
            min_items: json_non_neg_int(obj.get("minItems")),
            max_items: json_non_neg_int(obj.get("maxItems")),
            minimum: obj
                .get("minimum")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite()),
            maximum: obj
                .get("maximum")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite()),
            integer: obj.get("integer").and_then(Value::as_bool),
        };

        let Some(candidate) = normalize_single_field(&draft, i, &mut used_keys) else {
            continue;
        };
        let Ok(serialized) = serde_json::to_string(&candidate) else {
            continue;
        };
        let candidate_bytes = serialized.len() + 1;
        if total_bytes + candidate_bytes > MAX_PERSISTED_QUESTIONS_BYTES {
            break;
        }
        total_bytes += candidate_bytes;
        normalized.push(candidate);
    }

    normalized
}

pub fn field_allows_custom_replacement(field: &ElicitationField) -> bool {
    field
        .custom_field_key
        .as_deref()
        .is_some_and(|k| !k.is_empty())
        && field.custom_replaces_selection != Some(false)
}

fn field_display_label(field: &ElicitationField) -> &str {
    if let Some(h) = field.header.as_deref().map(str::trim)
        && !h.is_empty()
    {
        return h;
    }
    let t = field.title.trim();
    if !t.is_empty() {
        return t;
    }
    &field.key
}

fn extract_finite_number(val: &ElicitationValue) -> Option<(f64, bool)> {
    match val {
        ElicitationValue::Int(n) => Some((*n as f64, true)),
        ElicitationValue::Number(v) if v.is_finite() => Some((*v, v.fract() == 0.0)),
        _ => None,
    }
}

/// Validates user-submitted elicitation content against field schema constraints
/// (required, option membership, minLength/maxLength, minItems/maxItems, minimum/maximum,
/// integer, and customReplacesSelection).
pub fn validate_elicitation_response_content(
    fields: &[ElicitationField],
    content: Option<&BTreeMap<String, ElicitationValue>>,
) -> ElicitationValidationResult {
    let empty_map = BTreeMap::new();
    let data = content.unwrap_or(&empty_map);
    let mut field_errors: BTreeMap<String, String> = BTreeMap::new();
    let mut first_error: Option<String> = None;

    let mut set_err = |field: &ElicitationField, msg: String| {
        field_errors
            .entry(field.key.clone())
            .or_insert_with(|| msg.clone());
        if first_error.is_none() {
            first_error = Some(msg);
        }
    };

    for field in fields {
        let label = field_display_label(field);
        let raw = data.get(&field.key);
        let custom_raw = field.custom_field_key.as_deref().and_then(|k| data.get(k));
        if let Some(cr) = custom_raw
            && !matches!(cr, ElicitationValue::String(_))
        {
            set_err(field, format!("「{label}」的自定义输入必须是文本"));
            continue;
        }
        let custom_text = match custom_raw {
            Some(ElicitationValue::String(s)) => s.trim(),
            _ => "",
        };
        let allow_custom_replace = field_allows_custom_replacement(field);

        match field.kind {
            ElicitationFieldKind::SingleSelect => {
                let valid_values: HashSet<&str> = field
                    .options
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(|o| o.value.as_str())
                    .collect();
                if let Some(val) = raw {
                    let ElicitationValue::String(s) = val else {
                        set_err(field, format!("「{label}」需要选择一个有效选项"));
                        continue;
                    };
                    if s.is_empty() {
                        set_err(field, format!("「{label}」需要选择一个有效选项"));
                        continue;
                    }
                    if !valid_values.is_empty() && !valid_values.contains(s.as_str()) {
                        set_err(field, format!("「{label}」包含不在选项列表中的值"));
                        continue;
                    }
                }
                let has_valid_choice =
                    matches!(raw, Some(ElicitationValue::String(s)) if !s.is_empty());
                let has_valid_custom = allow_custom_replace && !custom_text.is_empty();
                if field.required && !has_valid_choice && !has_valid_custom {
                    set_err(field, format!("请完成必填项「{label}」"));
                }
            }
            ElicitationFieldKind::MultiSelect => {
                let valid_values: HashSet<&str> = field
                    .options
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(|o| o.value.as_str())
                    .collect();
                if let Some(val) = raw {
                    let ElicitationValue::StringArray(arr) = val else {
                        set_err(field, format!("「{label}」需要传入选项数组"));
                        continue;
                    };
                    if !arr.iter().all(|item| {
                        !item.is_empty()
                            && (valid_values.is_empty() || valid_values.contains(item.as_str()))
                    }) {
                        set_err(field, format!("「{label}」包含不在选项列表中的值"));
                        continue;
                    }
                    let count = arr.len() as u64;
                    if let Some(min_items) = field.min_items
                        && count < min_items
                    {
                        set_err(field, format!("「{label}」至少选择 {min_items} 项"));
                        continue;
                    }
                    if let Some(max_items) = field.max_items
                        && count > max_items
                    {
                        set_err(field, format!("「{label}」最多选择 {max_items} 项"));
                        continue;
                    }
                }
                let has_selection =
                    matches!(raw, Some(ElicitationValue::StringArray(arr)) if !arr.is_empty());
                let has_custom = allow_custom_replace && !custom_text.is_empty();
                if field.required && !has_selection && !has_custom {
                    set_err(field, format!("请完成必填项「{label}」"));
                    continue;
                }
                if field.required
                    && let Some(min_items) = field.min_items
                    && min_items > 0
                    && !has_custom
                {
                    let count = match raw {
                        Some(ElicitationValue::StringArray(arr)) => arr.len() as u64,
                        _ => 0,
                    };
                    if count < min_items {
                        set_err(field, format!("「{label}」至少选择 {min_items} 项"));
                    }
                }
            }
            ElicitationFieldKind::Text => {
                let Some(val) = raw else {
                    if field.required {
                        set_err(field, format!("请填写必填项「{label}」"));
                    }
                    continue;
                };
                let ElicitationValue::String(s) = val else {
                    set_err(field, format!("「{label}」必须是文本"));
                    continue;
                };
                if field.required && s.trim().is_empty() {
                    set_err(field, format!("请填写必填项「{label}」"));
                    continue;
                }
                let char_count = s.chars().count() as u64;
                if let Some(min_len) = field.min_length
                    && (field.required || !s.is_empty())
                    && char_count < min_len
                {
                    set_err(field, format!("「{label}」至少需要 {min_len} 个字符"));
                    continue;
                }
                if let Some(max_len) = field.max_length
                    && char_count > max_len
                {
                    set_err(field, format!("「{label}」不能超过 {max_len} 个字符"));
                    continue;
                }
            }
            ElicitationFieldKind::Number => {
                let Some(val) = raw else {
                    if field.required {
                        set_err(field, format!("请填写必填数字「{label}」"));
                    }
                    continue;
                };
                let Some((num, is_int)) = extract_finite_number(val) else {
                    set_err(field, format!("「{label}」必须是有效数字"));
                    continue;
                };
                if field.integer == Some(true) && !is_int {
                    set_err(field, format!("「{label}」必须为整数"));
                    continue;
                }
                if let Some(minimum) = field.minimum
                    && num < minimum
                {
                    set_err(field, format!("「{label}」不能小于 {minimum}"));
                    continue;
                }
                if let Some(maximum) = field.maximum
                    && num > maximum
                {
                    set_err(field, format!("「{label}」不能大于 {maximum}"));
                    continue;
                }
            }
            ElicitationFieldKind::Boolean => {
                let Some(val) = raw else {
                    if field.required {
                        set_err(field, format!("请确认必填项「{label}」"));
                    }
                    continue;
                };
                if !matches!(val, ElicitationValue::Bool(_)) {
                    set_err(field, format!("「{label}」必须是布尔值"));
                }
            }
        }
    }

    if let Some(error) = first_error {
        ElicitationValidationResult {
            ok: false,
            error: Some(error),
            field_errors: Some(field_errors),
        }
    } else {
        ElicitationValidationResult {
            ok: true,
            error: None,
            field_errors: None,
        }
    }
}

/// Validates an arbitrary JSON `Value` payload (rejecting non-object values such as arrays or scalars).
pub fn validate_elicitation_response_json(
    fields: &[ElicitationField],
    content: Option<&Value>,
) -> ElicitationValidationResult {
    let Some(val) = content else {
        return validate_elicitation_response_content(fields, None);
    };
    if val.is_null() {
        return validate_elicitation_response_content(fields, None);
    }
    let Some(obj) = val.as_object() else {
        return ElicitationValidationResult {
            ok: false,
            error: Some("表单响应内容必须是对象".to_string()),
            field_errors: None,
        };
    };

    // Convert JSON entries into ElicitationValue where possible; non-matching JSON types are
    // checked directly so field-level errors match TS verbatim.
    let mut map: BTreeMap<String, ElicitationValue> = BTreeMap::new();
    let mut bad_type_keys: HashSet<&str> = HashSet::new();
    for (k, v) in obj {
        match v {
            Value::Bool(b) => {
                map.insert(k.clone(), ElicitationValue::Bool(*b));
            }
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    map.insert(k.clone(), ElicitationValue::Int(i));
                } else if let Some(f) = n.as_f64() {
                    map.insert(k.clone(), ElicitationValue::Number(f));
                } else {
                    bad_type_keys.insert(k.as_str());
                }
            }
            Value::String(s) => {
                map.insert(k.clone(), ElicitationValue::String(s.clone()));
            }
            Value::Array(arr) => {
                if arr.iter().all(Value::is_string) {
                    let strings = arr
                        .iter()
                        .filter_map(|x| x.as_str().map(ToString::to_string))
                        .collect();
                    map.insert(k.clone(), ElicitationValue::StringArray(strings));
                } else {
                    // Preserve as empty-invalid marker by inserting a non-string/non-array sentinel
                    // or checking below. For multi_select with non-string elements, TS rejects as
                    // "包含不在选项列表中的值" (if it is an array).
                    map.insert(
                        k.clone(),
                        ElicitationValue::StringArray(vec![String::new()]),
                    );
                }
            }
            Value::Null | Value::Object(_) => {
                bad_type_keys.insert(k.as_str());
            }
        }
    }

    if !bad_type_keys.is_empty() {
        // Insert a mismatched type (Bool for non-boolean fields, Number(NaN) for boolean fields)
        // so field validation produces the exact per-field type error.
        for field in fields {
            if bad_type_keys.contains(field.key.as_str()) {
                let sentinel = match field.kind {
                    ElicitationFieldKind::Boolean => ElicitationValue::Number(f64::NAN),
                    _ => ElicitationValue::Bool(false),
                };
                map.insert(field.key.clone(), sentinel);
            }
            if let Some(ck) = field.custom_field_key.as_deref()
                && bad_type_keys.contains(ck)
            {
                map.insert(ck.to_string(), ElicitationValue::Bool(false));
            }
        }
    }

    validate_elicitation_response_content(fields, Some(&map))
}

/// Detects and strips `(Recommended)` / `（推荐）` prefixes and suffixes from option labels.
/// Callers should always keep the original raw string as `option.value`.
pub fn parse_recommended_label(raw: &str) -> ParsedRecommendedLabel {
    static PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    static SUFFIX_RE: OnceLock<Regex> = OnceLock::new();

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ParsedRecommendedLabel {
            label: String::new(),
            recommended: false,
        };
    }

    let prefix_re = PREFIX_RE.get_or_init(|| {
        Regex::new(
            r"(?i)^\s*(?:\(recommended\)|\[recommended\]|recommended:|（推荐）|\(推荐\)|\[推荐\]|推荐[:：])\s*",
        )
        .unwrap()
    });
    if prefix_re.is_match(trimmed) {
        let stripped = prefix_re.replace(trimmed, "").trim().to_string();
        return ParsedRecommendedLabel {
            label: if stripped.is_empty() {
                trimmed.to_string()
            } else {
                stripped
            },
            recommended: true,
        };
    }

    let suffix_re = SUFFIX_RE.get_or_init(|| {
        Regex::new(r"(?i)\s*(?:\(recommended\)|\[recommended\]|（推荐）|\(推荐\)|\[推荐\])\s*$")
            .unwrap()
    });
    if suffix_re.is_match(trimmed) {
        let stripped = suffix_re.replace(trimmed, "").trim().to_string();
        return ParsedRecommendedLabel {
            label: if stripped.is_empty() {
                trimmed.to_string()
            } else {
                stripped
            },
            recommended: true,
        };
    }

    ParsedRecommendedLabel {
        label: trimmed.to_string(),
        recommended: false,
    }
}

/// Allows only `http:` and `https:` URLs, blocking `javascript:`, `file:`, `data:`, etc.
pub fn parse_safe_http_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    Some(parsed.to_string())
}

/// Extracts `host` (`hostname[:port]`) from a validated `http(s)` URL.
pub fn extract_url_host(raw: Option<&str>) -> Option<String> {
    let safe = parse_safe_http_url(raw)?;
    let parsed = Url::parse(&safe).ok()?;
    let host = parsed.host_str()?;
    match parsed.port() {
        Some(port) => Some(format!("{host}:{port}")),
        None => Some(host.to_string()),
    }
}

/// Returns the first option marked `recommended == Some(true)`.
pub fn find_recommended_option(field: &ElicitationField) -> Option<&ElicitationOption> {
    field
        .options
        .as_deref()?
        .iter()
        .find(|opt| opt.recommended == Some(true))
}

/// Returns true when a set of fields supports one-click "Apply All Recommended":
/// - at least one field has a recommended option;
/// - every required field has either a recommended option or a `default_value`;
/// - the synthesized recommended content passes `validate_elicitation_response_content`.
pub fn can_apply_all_recommended(fields: &[ElicitationField]) -> bool {
    if fields.is_empty() {
        return false;
    }
    let mut has_any_recommended = false;
    for field in fields {
        if find_recommended_option(field).is_some() {
            has_any_recommended = true;
            continue;
        }
        if !field.required {
            continue;
        }
        if field.default_value.is_some() {
            continue;
        }
        return false;
    }
    if !has_any_recommended {
        return false;
    }
    let content = build_recommended_content(fields);
    validate_elicitation_response_content(fields, Some(&content)).ok
}

/// Builds the response `content` map corresponding to "Apply All Recommended".
pub fn build_recommended_content(
    fields: &[ElicitationField],
) -> BTreeMap<String, ElicitationValue> {
    let mut content = BTreeMap::new();
    for field in fields {
        let rec_options: Vec<&ElicitationOption> = field
            .options
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter(|opt| opt.recommended == Some(true))
            .collect();
        if field.kind == ElicitationFieldKind::SingleSelect
            && let Some(first) = rec_options.first()
        {
            content.insert(
                field.key.clone(),
                ElicitationValue::String(first.value.clone()),
            );
        } else if field.kind == ElicitationFieldKind::MultiSelect && !rec_options.is_empty() {
            content.insert(
                field.key.clone(),
                ElicitationValue::StringArray(
                    rec_options.iter().map(|o| o.value.clone()).collect(),
                ),
            );
        } else if let Some(default_val) = &field.default_value {
            content.insert(field.key.clone(), default_val.clone());
        }
    }
    content
}

fn option_label_by_value<'a>(field: &'a ElicitationField, value: &'a str) -> &'a str {
    field
        .options
        .as_deref()
        .and_then(|opts| opts.iter().find(|o| o.value == value))
        .map(|o| o.label.as_str())
        .unwrap_or(value)
}

fn format_single_field_answer(
    field: &ElicitationField,
    content: &BTreeMap<String, ElicitationValue>,
    redact_secrets: bool,
) -> Option<String> {
    let custom_text = field
        .custom_field_key
        .as_deref()
        .and_then(|k| content.get(k))
        .and_then(|v| match v {
            ElicitationValue::String(s) => Some(s.trim()),
            _ => None,
        })
        .unwrap_or("");
    let val = content.get(&field.key);

    if field.secret == Some(true) && redact_secrets {
        let has_secret = matches!(val, Some(ElicitationValue::String(s)) if !s.is_empty())
            || !custom_text.is_empty();
        return has_secret.then(|| "••••••".to_string());
    }

    match field.kind {
        ElicitationFieldKind::SingleSelect => {
            if !custom_text.is_empty() {
                return Some(custom_text.to_string());
            }
            if let Some(ElicitationValue::String(s)) = val
                && !s.trim().is_empty()
            {
                return Some(option_label_by_value(field, s).to_string());
            }
            None
        }
        ElicitationFieldKind::MultiSelect => {
            let mut parts: Vec<String> = Vec::new();
            if let Some(ElicitationValue::StringArray(arr)) = val {
                for item in arr {
                    if !item.trim().is_empty() {
                        parts.push(option_label_by_value(field, item).to_string());
                    }
                }
            }
            if !custom_text.is_empty() {
                parts.push(custom_text.to_string());
            }
            (!parts.is_empty()).then(|| parts.join("、"))
        }
        ElicitationFieldKind::Boolean => match val {
            Some(ElicitationValue::Bool(b)) => Some(if *b { "是" } else { "否" }.to_string()),
            _ => None,
        },
        ElicitationFieldKind::Number => match val {
            Some(ElicitationValue::Int(n)) => Some(n.to_string()),
            Some(ElicitationValue::Number(v)) if v.is_finite() => Some(v.to_string()),
            _ => None,
        },
        ElicitationFieldKind::Text => match val {
            Some(ElicitationValue::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
            _ => None,
        },
    }
}

/// Formats a human-readable Q&A summary (for ExecutionSteps echo & Feishu receipts),
/// automatically redacting `field.secret == Some(true)` values as `••••••`.
pub fn format_elicitation_answer_summary(
    fields: &[ElicitationField],
    response: &ElicitationResponsePayload,
) -> String {
    if response.action != ElicitationAction::Accept {
        return if response.action == ElicitationAction::Decline {
            "已跳过提问".to_string()
        } else {
            "已取消提问".to_string()
        };
    }
    if fields.is_empty() {
        return "已确认".to_string();
    }
    let empty_map = BTreeMap::new();
    let content = response.content.as_ref().unwrap_or(&empty_map);
    let mut lines = Vec::with_capacity(fields.len());
    for (idx, field) in fields.iter().enumerate() {
        let formatted = format_single_field_answer(field, content, true);
        let fallback_title = format!("问题 {}", idx + 1);
        let title = field
            .header
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                let t = field.title.trim();
                (!t.is_empty()).then_some(t)
            })
            .unwrap_or(&fallback_title);
        let display_val = formatted.as_deref().unwrap_or("（未填）");
        if fields.len() > 1 {
            lines.push(format!("{}. {title}：{display_val}", idx + 1));
        } else {
            lines.push(format!("{title}：{display_val}"));
        }
    }
    lines.join("\n")
}

/// Formats structured user selections as a continuation prompt for synthetic / async follow-up turns.
pub fn format_elicitation_answer_prompt(
    fields: &[ElicitationField],
    response: &ElicitationResponsePayload,
) -> String {
    if response.action != ElicitationAction::Accept {
        return "我选择跳过上述提问，请基于你的推荐方案或合理默认直接继续。".to_string();
    }
    if fields.is_empty() {
        return "已确认，请继续。".to_string();
    }
    let empty_map = BTreeMap::new();
    let content = response.content.as_ref().unwrap_or(&empty_map);
    if fields.len() == 1 {
        let field = &fields[0];
        let ans = format_single_field_answer(field, content, false);
        return format!(
            "关于「{}」，我的选择是：{}",
            field.title,
            ans.as_deref().unwrap_or("（未填写）")
        );
    }
    let mut lines = Vec::with_capacity(fields.len() + 1);
    lines.push("以下是我对你提出的问题的选择：".to_string());
    for (idx, field) in fields.iter().enumerate() {
        let ans = format_single_field_answer(field, content, false);
        lines.push(format!(
            "{}. {}\n   选择：{}",
            idx + 1,
            field.title,
            ans.as_deref().unwrap_or("（未填写）")
        ));
    }
    lines.join("\n")
}
