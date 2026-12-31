//! Stream-adapter utilities for normalizing tool calls, bounding tool inputs/outputs and
//! trace prose, stripping CLI fallback noise, and extracting touched file paths.
//!
//! Mirrors `src/hub/stream_adapters.ts`.

use std::collections::HashSet;
use std::sync::OnceLock;

use mgs_core::validate::clip_head_tail_utf8;
use mgs_protocol::{
    MAX_TOOL_INPUT_BYTES, MAX_TOOL_OUTPUT_BYTES, MAX_TRACE_TEXT_BYTES, RunToolCategory,
    RunTraceEventPayload,
};
use regex::Regex;
use serde_json::Value;

/// Trace event payload without `seq` and `ts`, mirroring TS `PartialTraceEvent`.
pub type PartialTraceEvent = RunTraceEventPayload;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BoundedToolInput {
    pub text: Option<String>,
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BoundedToolOutput {
    pub output: Option<String>,
    pub output_bytes: Option<u64>,
    pub output_truncated: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BoundedTraceText {
    pub text: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TouchedFiles {
    pub all: Vec<String>,
    pub read: Vec<String>,
    pub written: Vec<String>,
}

fn cli_noise_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)^Model ".*" is not available right now; using ".*" instead\.?(?: Use /model to choose another model\.?)?$"#,
        )
        .expect("valid CLI_NOISE_RE")
    })
}

/// Strips transient CLI model-fallback banner lines from raw output text.
pub fn strip_cli_noise(text: &str) -> String {
    let re = cli_noise_re();
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .filter(|line| !re.is_match(line.trim()))
        .collect::<Vec<_>>()
        .join("\n")
}

fn clip_tool_summary(raw: &str, is_path: bool) -> String {
    let flat = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let char_count = flat.chars().count();
    if char_count <= 90 {
        return flat;
    }
    if is_path {
        let tail: String = flat.chars().skip(char_count.saturating_sub(88)).collect();
        return format!("…{tail}");
    }
    flat.chars().take(90).collect()
}

fn first_non_empty_str<'a>(
    obj: &'a serde_json::Map<String, Value>,
    keys: &[&str],
) -> Option<&'a str> {
    for &key in keys {
        if let Some(s) = obj.get(key).and_then(Value::as_str)
            && !s.is_empty()
        {
            return Some(s);
        }
    }
    None
}

/// Extracts a concise human-readable summary string (max ~90 chars) from a tool input payload.
pub fn summarize_tool_input(inp: Option<&Value>) -> String {
    let Some(inp) = inp else {
        return String::new();
    };
    if let Some(s) = inp.as_str() {
        let trimmed = s.trim();
        return clip_tool_summary(trimmed, trimmed.starts_with('/') && !trimmed.contains(' '));
    }
    let Some(rec) = inp.as_object() else {
        return String::new();
    };

    if let Some(cmd_raw) = first_non_empty_str(rec, &["command", "cmd", "CommandLine"]) {
        return clip_tool_summary(cmd_raw, false);
    }

    if let Some(path_raw) = first_non_empty_str(
        rec,
        &[
            "file_path",
            "TargetFile",
            "Path",
            "AbsolutePath",
            "path",
            "DirectoryPath",
            "SearchPath",
        ],
    ) {
        return clip_tool_summary(path_raw, true);
    }

    if let Some(other_raw) = first_non_empty_str(
        rec,
        &[
            "pattern",
            "Pattern",
            "query",
            "Query",
            "url",
            "Url",
            "prompt",
            "Prompt",
            "description",
            "Description",
            "objective",
            "Objective",
            "task",
            "Task",
        ],
    ) {
        return clip_tool_summary(other_raw, false);
    }

    String::new()
}

/// Serializes and bounds a tool input payload to `MAX_TOOL_INPUT_BYTES` using head+tail UTF-8 clipping.
pub fn format_tool_input_bounded(inp: Option<&Value>) -> BoundedToolInput {
    let Some(inp) = inp else {
        return BoundedToolInput::default();
    };
    if inp.is_null() {
        return BoundedToolInput::default();
    }
    let raw = match inp {
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    };
    if raw.trim().is_empty() {
        return BoundedToolInput::default();
    }
    let head = 10 * 1024;
    let tail = MAX_TOOL_INPUT_BYTES.saturating_sub(head);
    let clipped = clip_head_tail_utf8(&raw, head, tail, false);
    BoundedToolInput {
        text: Some(clipped.text),
        truncated: clipped.truncated.then_some(true),
    }
}

/// Serializes and bounds a tool output payload to `MAX_TOOL_OUTPUT_BYTES` using head+tail UTF-8 clipping.
pub fn format_tool_output_bounded(raw_out: Option<&Value>) -> BoundedToolOutput {
    let Some(raw_out) = raw_out else {
        return BoundedToolOutput::default();
    };
    if raw_out.is_null() {
        return BoundedToolOutput::default();
    }
    let raw = match raw_out {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(|item| {
                if let Some(s) = item.as_str() {
                    return s.to_string();
                }
                if let Some(text) = item
                    .as_object()
                    .and_then(|o| o.get("text"))
                    .and_then(Value::as_str)
                {
                    return text.to_string();
                }
                serde_json::to_string(item).unwrap_or_else(|_| item.to_string())
            })
            .collect::<Vec<_>>()
            .join("\n"),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    };
    let head = 20 * 1024;
    let tail = MAX_TOOL_OUTPUT_BYTES.saturating_sub(head);
    let clipped = clip_head_tail_utf8(&raw, head, tail, false);
    BoundedToolOutput {
        output: Some(clipped.text),
        output_bytes: Some(clipped.bytes as u64),
        output_truncated: clipped.truncated.then_some(true),
    }
}

/// Bounds assistant/thinking trace prose to `MAX_TRACE_TEXT_BYTES` using head+tail UTF-8 clipping.
pub fn format_trace_text_bounded(raw: &str) -> BoundedTraceText {
    let head = 40 * 1024;
    let tail = MAX_TRACE_TEXT_BYTES.saturating_sub(head);
    let clipped = clip_head_tail_utf8(raw, head, tail, false);
    BoundedTraceText {
        text: clipped.text,
        truncated: clipped.truncated,
    }
}

/// Classifies a coding agent tool name (and optional structured input) into a normalized [`RunToolCategory`].
pub fn classify_tool_name(tool_name: &str, input: Option<&Value>) -> RunToolCategory {
    static BASH_RE: OnceLock<Regex> = OnceLock::new();
    static MEDIA_RE: OnceLock<Regex> = OnceLock::new();
    static SUBAGENT_RE: OnceLock<Regex> = OnceLock::new();
    static WEB_RE: OnceLock<Regex> = OnceLock::new();
    static WRITE_RE: OnceLock<Regex> = OnceLock::new();
    static SEARCH_RE: OnceLock<Regex> = OnceLock::new();
    static READ_RE: OnceLock<Regex> = OnceLock::new();

    let lower = tool_name.trim().to_ascii_lowercase();

    let bash_re = BASH_RE.get_or_init(|| {
        Regex::new(r"^(?:bash|sh|shell|exec|command_execution|run_command|execute|terminal)$")
            .unwrap()
    });
    if bash_re.is_match(&lower) {
        return RunToolCategory::Bash;
    }
    if lower.starts_with("mcp__") || lower.contains("mcp") {
        return RunToolCategory::Mcp;
    }

    let media_re = MEDIA_RE
        .get_or_init(|| Regex::new(r"image[_-]?gen|generate_image|image-generator").unwrap());
    if let Some(rec) = input.and_then(Value::as_object) {
        let type_name = rec
            .get("TypeName")
            .or_else(|| rec.get("typeName"))
            .map(|v| match v {
                Value::String(s) => s.as_str().to_ascii_lowercase(),
                Value::Null => String::new(),
                other => other.to_string().to_ascii_lowercase(),
            })
            .unwrap_or_default();
        if media_re.is_match(&type_name) {
            return RunToolCategory::Media;
        }
    }
    if media_re.is_match(&lower) {
        return RunToolCategory::Media;
    }

    let subagent_re = SUBAGENT_RE.get_or_init(|| {
        Regex::new(
            r"(?:collab_agent|collab_tool|wait_agent|send_input|close_agent|subagent|invoke_subagent|delegate|spawn_agent|agent_task|task(?:_tool)?$)",
        )
        .unwrap()
    });
    if subagent_re.is_match(&lower) {
        return RunToolCategory::Subagent;
    }

    let web_re = WEB_RE.get_or_init(|| {
        Regex::new(r"web_search|search_web|fetch|read_url|webfetch|browser").unwrap()
    });
    if web_re.is_match(&lower) {
        return RunToolCategory::Web;
    }

    let write_re = WRITE_RE.get_or_init(|| {
        Regex::new(
            r"write|edit|replace|patch|file_change|create_file|delete_file|notebookedit|notebook_edit|sed_file",
        )
        .unwrap()
    });
    if write_re.is_match(&lower) {
        return RunToolCategory::Write;
    }

    let search_re =
        SEARCH_RE.get_or_init(|| Regex::new(r"grep|glob|search|find|list_dir|ls$").unwrap());
    if search_re.is_match(&lower) {
        return RunToolCategory::Search;
    }

    let read_re = READ_RE.get_or_init(|| Regex::new(r"read|view|cat|open_file").unwrap());
    if read_re.is_match(&lower) {
        return RunToolCategory::Read;
    }

    RunToolCategory::Other
}

/// Extracts up to 24 unique touched file paths from a tool's input payload, partitioned by read vs write.
pub fn extract_touched_files(tool_name: &str, input: Option<&Value>) -> TouchedFiles {
    let cat = classify_tool_name(tool_name, input);
    let mut paths: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut collect = |v: Option<&Value>| {
        if let Some(s) = v.and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty()
                && s.chars().count() < 400
                && !s.contains('\n')
                && seen.insert(trimmed.to_string())
                && paths.len() < 24
            {
                paths.push(trimmed.to_string());
            }
        }
    };

    if let Some(rec) = input.and_then(Value::as_object) {
        for key in [
            "file_path",
            "path",
            "Path",
            "AbsolutePath",
            "TargetFile",
            "target_file",
            "targetFile",
            "file",
            "DirectoryPath",
            "SearchPath",
        ] {
            collect(rec.get(key));
        }
        if let Some(arr) = rec.get("paths").and_then(Value::as_array) {
            for p in arr {
                collect(Some(p));
            }
        }
        if let Some(arr) = rec.get("files").and_then(Value::as_array) {
            for p in arr {
                collect(Some(p));
            }
        }
        if let Some(arr) = rec.get("changes").and_then(Value::as_array) {
            for ch in arr {
                if let Some(obj) = ch.as_object() {
                    collect(obj.get("path"));
                }
            }
        }
    }

    match cat {
        RunToolCategory::Write => TouchedFiles {
            written: paths.clone(),
            read: Vec::new(),
            all: paths,
        },
        RunToolCategory::Read | RunToolCategory::Search => TouchedFiles {
            read: paths.clone(),
            written: Vec::new(),
            all: paths,
        },
        _ => TouchedFiles {
            all: paths,
            read: Vec::new(),
            written: Vec::new(),
        },
    }
}

/// Converts a JSON numeric value to a non-negative integer count (0 if invalid/negative/non-finite).
pub fn to_safe_count(v: Option<&Value>) -> u64 {
    let Some(v) = v else {
        return 0;
    };
    if let Some(u) = v.as_u64() {
        return u;
    }
    if let Some(i) = v.as_i64() {
        return if i >= 0 { i as u64 } else { 0 };
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
        && f >= 0.0
    {
        return f.floor() as u64;
    }
    0
}
