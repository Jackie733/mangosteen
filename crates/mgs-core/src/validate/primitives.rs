//! Primitive validation predicates, ID regexes, extension-key safety, and UTF-8 truncation.
//!
//! Mirrors `src/core/validate/primitives.ts`.

use std::sync::LazyLock;

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde_json::{Map, Value};
use url::Url;

/// JS `Number.MAX_SAFE_INTEGER` (`2^53 - 1`), preserved for schema parity.
pub const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

pub static CONTROL_CHARS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]").expect("valid regex"));

pub static TASK_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^task-[a-z0-9]{6,24}$").expect("valid regex"));

pub static TOKEN_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").expect("valid regex"));

pub static SHA256_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").expect("valid regex"));

const FORBIDDEN_EXTENSION_KEYS: &[&str] = &["__proto__", "constructor", "prototype"];

pub fn has_control_chars(value: &str) -> bool {
    value
        .bytes()
        .any(|b| matches!(b, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f))
}

pub fn is_safe_text_str(value: &str, max_bytes: usize, allow_empty: bool) -> bool {
    if !allow_empty && value.trim().is_empty() {
        return false;
    }
    if value.len() > max_bytes {
        return false;
    }
    !has_control_chars(value)
}

pub fn is_safe_text(value: &Value, max_bytes: usize, allow_empty: bool) -> bool {
    value
        .as_str()
        .is_some_and(|s| is_safe_text_str(s, max_bytes, allow_empty))
}

pub fn is_safe_https_url(raw: &Value, max_bytes: usize) -> bool {
    let Some(s) = raw.as_str() else {
        return false;
    };
    if !is_safe_text_str(s, max_bytes, false) {
        return false;
    }
    match Url::parse(s) {
        Ok(parsed) => parsed.scheme() == "https" || parsed.scheme() == "http",
        Err(_) => false,
    }
}

pub fn is_record(value: &Value) -> bool {
    value.is_object()
}

pub fn is_safe_int(value: &Value, min: i64) -> bool {
    let Some(n) = value.as_i64() else {
        // Also tolerate whole-number floats that fit in safe integer range (JS numbers have no int/float split).
        if let Some(f) = value.as_f64()
            && f.is_finite()
            && f.fract() == 0.0
            && f >= min as f64
            && f <= MAX_SAFE_INT as f64
        {
            return true;
        }
        return false;
    };
    n >= min && n <= MAX_SAFE_INT
}

pub fn as_safe_int(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        if (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&n) {
            return Some(n);
        }
        return None;
    }
    if let Some(f) = value.as_f64()
        && f.is_finite()
        && f.fract() == 0.0
        && f >= (-MAX_SAFE_INT) as f64
        && f <= MAX_SAFE_INT as f64
    {
        return Some(f as i64);
    }
    None
}

pub fn assert_safe_extension_keys(
    obj: &Map<String, Value>,
    label: &str,
    error_code: MangosteenErrorCode,
    max_key_bytes: usize,
) -> MangosteenResult<()> {
    for key in obj.keys() {
        if FORBIDDEN_EXTENSION_KEYS.contains(&key.as_str())
            || !is_safe_text_str(key, max_key_bytes, false)
        {
            return Err(MangosteenError::new(
                error_code,
                format!("{label} 包含非法字段名"),
            ));
        }
    }
    Ok(())
}

pub fn assert_task_id(id: &str) -> MangosteenResult<&str> {
    if !TASK_ID_RE.is_match(id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的任务编号: {id}"),
        ));
    }
    Ok(id)
}

/// Truncates UTF-8 text to at most `max_bytes` without splitting multi-byte characters.
pub fn truncate_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}
